// Mizan server: auth + shared database + static frontend.
//   npm run build && npm start        → http://localhost:8069
// Environment variables: server/config.js and docs/CONFIGURATION.md.
import { createServer } from 'node:http';
import { constants as zlibConstants, gzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { closeSync, openSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { seed } from '../src/seed.js';
import { applyDiff, assignIds, diffDb, repairSeq } from '../src/sync.js';
import { runOperation } from '../src/operations.js';
import { backupSummary, checkBackup } from '../src/backup.js';
import { auditEntries } from '../src/audit.js';
import { backfillAuditOwnership } from './audit-ownership.js';
import { scopeAuditRows } from '../src/companyView.js';
import { OPTIONAL_COMPANY_MODELS, sharedCompanyValue } from '../src/company-visibility.js';
import { partnerAuditMeta } from '../src/models/auditRules.js';
import { installCustomFields } from '../src/models/studio.js';
import { claimWriter, loadRepaired, openStorage } from './storage.js';
import { runPosting } from './posting.js';
import { applyDigitizedBill } from './digitized-store.js';
import { openBlobs, RASTER, referencesBlob } from './blobs.js';
import { cacheControl, encodeBody, isImmutable } from './compress.js';
import { handleApi, publicApply, publicBook, publicCart, publicOrder, publicOrderStatus, publicRegister, publicSite, publicSlots } from './api.js';
import { migrate } from '../src/migrations.js';
import { createVisitTracker, visitKey, publicAnswer, publicAsk, publicBlogPost, publicBlogSite, publicForumThread, publicVote } from './blog.js';
import { smtpConfig } from './smtp.js';
import { hasDeliveryMails, sendDeliveryMails } from './deliveryMail.js';
import { saleMailEvents, sendSaleMails } from './saleMail.js';
import { hasDeliverySms, sendDeliverySms } from './deliverySms.js';
import { createMailTransport } from './mailTransport.js';
import { livechatInfo, livechatMessage, livechatPoll, livechatRate, livechatStart } from './livechat.js';
import { normalizeVendorBillMailInput } from './vendorBillMailAdapter.js';
import { handleVendorBillMail } from './vendorBillMailRoute.js';
import { recordSent, sendDocument, sendFollowUp, sendMailing, sendCustomerStatement, withDocumentSendLock } from './mail.js';
import { renderReportPdf } from './reportPdf.js';
import { buildReportTable, snapshotReportTable, snapshotPdfScopeMatches, REPORT_PDF_KINDS } from './reportTables.js';
import { deliver, deliverMailing, resumeQueued, trackingResponse } from './mailtrack.js';
import { dueAbWinners, dueMailings, selectWinner, sendWinner } from '../src/models/mailing.js';
import { handleWebhook, MAX_WEBHOOK_BODY, readRaw, verifyWebhook, WEBHOOK_WRITE } from './whatsapp.js';
import { aiDraft, createDigitizedBill, finishDigitizedBill, ingestIot, integrationStatus, issueIotToken, quoteShipping, sendSmsCampaign, sendWhatsApp, syncMarketplace } from './integrations.js';
import { etaConfig, refreshEtaStatus, submitEtaDocument } from './etaEg.js';
import { flickConfig, pollFlickDocuments, refreshFlickStatus, submitFlickDocument } from './flickAe.js';
import { checkPagePassword, resolveUrl, robots, sitemap } from '../src/models/websiteplus.js';
import { SHARED_MODELS, read, search } from '../src/orm.js';
import { countProduct } from '../src/models/valuation.js';
import { createPortal } from './portal.js';
import { routePaymentWebhook } from './paymentWebhook.js';
import { createSigning, publicOrigin, remindSigners, sendSignRequest } from './signing.js';
import { sharePage, smsInbound, SMS_PATH, SMS_WRITE } from './inbound.js';

const ENV = process.env;
/** Server actions: endpoint → integration it needs, model it touches, extra models it logs to, admin-only flag, implementation. */
const ACTIONS = {
  '/api/ai/draft': { need: 'ai', model: (b) => b.model, run: (b, u, _store, view) => aiDraft(view, u, b) },
  '/api/integrations/digitize-new-bill': { need: 'ai', model: () => 'account.move', run: (b, u, store) => {
    const company_id = b.company_id ?? selectionFor(u).current_company_id;
    checkSelection(u, { current_company_id: company_id, allowed_company_ids: [company_id] });
    return createDigitizedBill(store, { ...b, company_id });
  } },
  '/api/integrations/digitize': { need: 'ai', model: () => 'account.move', run: (b, _u, store) => finishDigitizedBill(store, b) },
  // Sending also logs a WhatsApp message, so the store may write that model on top of the user's own.
  '/api/integrations/whatsapp': { need: 'whatsapp', model: (b) => b.model, extra: ['whatsapp.message'], run: (b, u, store) => sendWhatsApp(ENV, store, u, b) },
  '/api/integrations/sms-campaign': { need: 'sms', model: () => 'sms.campaign', run: (b, u, store) => sendSmsCampaign(ENV, store, b) },
  '/api/integrations/eta-submit': {
    need: 'eta',
    model: () => 'account.move',
    run: (b, u) => {
      const startEpoch = epoch;
      const s = storeFor({ ...writeOptions(u), isAdmin: true }, u.login, () => scopeFor(u));
      return submitEtaDocument(ENV, {
        ...s,
        get: () => { sameEpoch(startEpoch); return s.get(); },
        commit: (next) => { sameEpoch(startEpoch); return s.commit(next); },
        check: () => { sameEpoch(startEpoch); return s.check?.(); },
      }, b);
    },
  },
  '/api/integrations/eta-status': {
    need: 'eta',
    model: () => 'account.move',
    run: (b, u) => {
      const startEpoch = epoch;
      const s = storeFor({ ...writeOptions(u), isAdmin: true }, u.login, () => scopeFor(u));
      return refreshEtaStatus(ENV, {
        ...s,
        get: () => { sameEpoch(startEpoch); return s.get(); },
        commit: (next) => { sameEpoch(startEpoch); return s.commit(next); },
        check: () => { sameEpoch(startEpoch); return s.check?.(); },
      }, b);
    },
  },
  // UAE e-invoices through Flick: the server writes the Flick filing fields, so the store runs with manager rights.
  '/api/integrations/flick-submit': {
    need: 'flick',
    model: () => 'account.move',
    run: (b, u) => submitFlickDocument(ENV, flickStore(u), b),
  },
  '/api/integrations/flick-status': {
    need: 'flick',
    model: () => 'account.move',
    run: (b, u) => refreshFlickStatus(ENV, flickStore(u), b),
  },
  '/api/integrations/shipping-rate': { need: 'shipping_api', model: () => 'sale.order', run: (b, _u, _store, view) => quoteShipping(ENV, view, b) },
  '/api/integrations/marketplace-sync': { need: 'marketplace', admin: true, model: () => 'marketplace.connector', run: (b, _u, _store, view) => syncMarketplace(view, b) },
  '/api/iot/token': { admin: true, model: () => 'iot.device', run: (b, _u, _store, view) => issueIotToken(view, b) },
  '/api/barcode/count': { model: () => 'product', apps: ['barcode', 'inventory'], extra: ['stock.inventory.count', 'stock.valuation.layer', 'account.move'], run: (b, _u, _store, view) => {
    if (typeof b.observed !== 'number' || !Number.isFinite(b.observed)) throw new Error('A finite observed quantity is required');
    const company = b.company ?? view.settings.current_company_id ?? 1;
    if (!Number.isSafeInteger(company) || !(view.records['res.company'] ?? []).some((c) => c.id === company && c.active !== false)) throw new Error('Select an existing active company');
    return { db: countProduct(view, { productId: Number(b.productId), counted: Number(b.counted), observed: b.observed, company }) };
  } },
  // E-signature: email each signer their private link (server/signing.js serves the link).
  // Signer links carry private tokens, so they are only built on the configured public address, never from the request's Host header.
  '/api/sign/send': { need: 'smtp', model: () => 'sign.request', run: (b, u, store) => sendSignRequest(SMTP, store, b, publicOrigin()) },
  '/api/sign/remind': { need: 'smtp', model: () => 'sign.request', run: (b, u, store) => remindSigners(SMTP, store, b, publicOrigin()) },
};

const SMTP = smtpConfig();

/** Store for a Flick action: manager rights for the Flick fields, and refused once a restore replaced the database. */
function flickStore(u) {
  const startEpoch = epoch;
  const s = storeFor({ ...writeOptions(u), isAdmin: true }, u.login, () => scopeFor(u));
  return {
    ...s,
    get: () => { sameEpoch(startEpoch); return s.get(); },
    commit: (next) => { sameEpoch(startEpoch); return s.commit(next); },
    check: () => { sameEpoch(startEpoch); return s.check?.(); },
  };
}
import { menuModelsForApps, models, modelsForApps, redactForApps, writableModelsForApps, readOnlyForApps, scopedWritableModels, uninstalledModels } from '../src/models/index.js';
const MAX_AUDIT_MODELS = 20;

function parseAuditDateBound(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (dateMatch) {
    const [, y, m, d] = dateMatch;
    const year = Number(y), month = Number(m), day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const dt = new Date(Date.UTC(year, month - 1, day));
    if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
    return {
      type: 'date',
      raw: s,
      startMs: dt.getTime(),
      endMs: dt.getTime() + 86400000 - 1,
    };
  }
  const tsMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (tsMatch) {
    const [, y, m, d, hh, mm, ss] = tsMatch;
    const year = Number(y), month = Number(m), day = Number(d);
    const hour = Number(hh), min = Number(mm), sec = Number(ss);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    if (hour > 23 || min > 59 || sec > 59) return null;
    const utcDate = new Date(Date.UTC(year, month - 1, day));
    if (utcDate.getUTCFullYear() !== year || utcDate.getUTCMonth() !== month - 1 || utcDate.getUTCDate() !== day) return null;
    let fullIso = s.includes('T') ? s : s.replace(' ', 'T');
    if (!tsMatch[8]) {
      fullIso += 'Z';
    } else if (/^[+-]\d{4}$/.test(tsMatch[8])) {
      const idx = fullIso.lastIndexOf(tsMatch[8]);
      fullIso = fullIso.slice(0, idx) + tsMatch[8].slice(0, 3) + ':' + tsMatch[8].slice(3);
    }
    const dt = new Date(fullIso);
    if (!Number.isFinite(dt.getTime())) return null;
    return {
      type: 'timestamp',
      raw: s,
      startMs: dt.getTime(),
      endMs: dt.getTime(),
      iso: dt.toISOString(),
    };
  }
  return null;
}
import { runScheduledJobs } from '../src/models/scheduler.js';
import { restrictRecords, scopeAuditChanges, setCompanies, visibleTo } from '../src/models/company.js';
import { scheduleSnapshots } from './backup.js';
import { checkConfig } from './config.js';
import { log, redactPath } from './log.js';

const configProblems = checkConfig();
if (configProblems.length) {
  for (const problem of configProblems) log('error', 'Invalid configuration', { problem });
  process.exit(1);
}

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
// Built client; MIZAN_DIST points elsewhere (tests use a small fixture so they do not depend on a prior build).
const DIST = resolve(process.env.MIZAN_DIST || join(ROOT, 'dist'));
const PORT = Number(process.env.PORT ?? 8069);
const SESSION_DAYS = 14;
const MAX_BODY = 5 * 1024 * 1024;
const MAX_BACKUP = 200 * 1024 * 1024; // matches the whole-db size cap in src/sync.js
const COOKIE = 'mizan_session';
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const IDEMPOTENCY_KEY_MAX = 200;

const DB_PATH = process.env.MIZAN_DB || join(ROOT, 'mizan.sqlite');
const sql = new DatabaseSync(DB_PATH);
// Wiping everything back to demo data is off unless MIZAN_ALLOW_RESET=1, or NODE_ENV=development (and not MIZAN_ALLOW_RESET=0).
const RESET_ALLOWED = process.env.MIZAN_ALLOW_RESET === '1' || (process.env.NODE_ENV === 'development' && process.env.MIZAN_ALLOW_RESET !== '0');
sql.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, login TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
    salt TEXT NOT NULL, hash TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, apps TEXT
  );
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS api_keys (key_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS idempotency (user_id INTEGER NOT NULL, key TEXT NOT NULL, model TEXT NOT NULL, record_id INTEGER NOT NULL, created INTEGER NOT NULL, response TEXT, PRIMARY KEY (user_id, key));
  CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, model TEXT NOT NULL, res_id INTEGER NOT NULL, action TEXT NOT NULL, changes TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS audit_log_record ON audit_log (model, res_id);
`);

try { sql.exec('ALTER TABLE users ADD COLUMN apps TEXT'); } catch { /* column already exists */ }
// companies: the company ids a user may work in (null = all); selection: their own company switcher state (JSON).
try { sql.exec('ALTER TABLE users ADD COLUMN companies TEXT'); } catch { /* column already exists */ }
try { sql.exec('ALTER TABLE users ADD COLUMN selection TEXT'); } catch { /* column already exists */ }

/** Comma-separated app ids a user may open; null/empty = all apps. */
const parseApps = (v) => (v ? String(v).split(',').map((x) => x.trim()).filter((x) => /^[a-z]+$/.test(x)) : null);
/** Comma-separated company ids a user may work in; null/empty = all companies. */
const parseCompanies = (v) => {
  const parts = String(v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const ids = [...new Set(parts.map(Number))];
  // A stored grant that cannot be read must not turn into "every company": it grants none.
  return ids.every((n) => Number.isInteger(n) && n > 0) ? ids : [];
};
const userOf = (row) => ({
  id: row.id, login: row.login, name: row.name, isAdmin: !!row.is_admin, apps: parseApps(row.apps),
  companies: parseCompanies(row.companies), selection: row.selection ?? null,
});

// ---- database: one row per record, incremental saves (see storage.js) ----
let writer;
try {
  writer = claimWriter(sql, { force: process.env.MIZAN_FORCE_TAKEOVER === '1' });
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
// A competing process may hold the write lock for a moment: wait for it instead of failing, and never let a failed renewal kill the timer.
sql.exec('PRAGMA busy_timeout = 5000');
setInterval(() => { try { writer.renew(); } catch (e) { console.error(`Lease renewal failed, will retry: ${e.message}`); } }, 10 * 1000).unref();
process.on('exit', () => { try { writer.release(); } catch { /* database already closed */ } });
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(0));
// IPC lets Windows test hosts request a normal exit (TerminateProcess skips exit handlers).
process.on('message', (message) => { if (message === 'shutdown') process.exit(0); });
/** Stop (and refuse the write) when another server took over this database. */
const ownLease = () => {
  try {
    writer.assert();
  } catch (e) {
    console.error(e.message);
    setImmediate(() => process.exit(1));
    throw e;
  }
};
/** A direct SQLite write (sessions, users, API keys) only runs while this server still holds the lease. */
const writeSql = (text, ...args) => {
  const outer = sql.isTransaction;
  if (!outer) sql.exec('BEGIN IMMEDIATE');
  try {
    ownLease();
    const result = sql.prepare(text).run(...args);
    if (!outer) sql.exec('COMMIT');
    return result;
  } catch (e) {
    if (!outer) sql.exec('ROLLBACK');
    throw e;
  }
};
const storage = openStorage(sql, { beforeWrite: ownLease });
ownLease();
if (!sql.prepare('PRAGMA table_info(idempotency)').all().some((c) => c.name === 'response')) sql.exec('ALTER TABLE idempotency ADD COLUMN response TEXT');
if (!sql.prepare('PRAGMA table_info(audit_log)').all().some((c) => c.name === 'company_id')) sql.exec('ALTER TABLE audit_log ADD COLUMN company_id INTEGER');
if (!sql.prepare('PRAGMA table_info(audit_log)').all().some((c) => c.name === 'audited')) sql.exec('ALTER TABLE audit_log ADD COLUMN audited INTEGER');
if (!sql.prepare('PRAGMA table_info(audit_log)').all().some((c) => c.name === 'company_ids')) sql.exec('ALTER TABLE audit_log ADD COLUMN company_ids TEXT');
if (!sql.prepare('PRAGMA table_info(audit_log)').all().some((c) => c.name === 'shared')) sql.exec('ALTER TABLE audit_log ADD COLUMN shared INTEGER');
const blobs = openBlobs(sql, { beforeWrite: ownLease });
let db = loadRepaired(storage, (loaded) => repairSeq(migrate(loaded)));
backfillAuditOwnership(sql, db, ownLease);
{
  const moved = blobs.externalize(db); // Migrate legacy inline uploads after schema/sequence repair.
  if (moved !== db) { storage.save(db, moved); db = moved; }
}
/** Persist and adopt a new database state; `full` rewrites everything (reset, first start). */
let revision = 0;
const startedAt = Date.now().toString(36);
const logChange = sql.prepare('INSERT INTO audit_log (at, actor, model, res_id, action, changes, company_id, audited, company_ids, shared) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
/**
 * Store `next` and log, with server time and who did it, every record it creates, changes or deletes. The log is
 * append-only: nothing in the app updates or deletes its rows. A full replace (restore, reset) is logged as one row.
 */
const commitDb = (raw, { full = false, actor = 'system', action = 'replace', audit = true, alongside = () => {} } = {}) => {
  const next = blobs.externalize(raw);
  const at = new Date().toISOString();
  const entries = !audit ? [] : full ? [{ model: '*', res_id: 0, action, changes: {} }] : auditEntries(db, next);
  // The log rows and the data are written in one transaction: a failed save leaves neither behind.
  const nextEpoch = full ? Math.max(epoch + 1, Date.now()) : epoch;
  storage.save(full ? null : db, next, () => {
    alongside();
    if (full) writeSql("INSERT INTO kv (key, value) VALUES ('epoch', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(nextEpoch));
    for (const e of entries) {
      const source = e.action === 'delete' ? db : next;
      const model = e.model === 'mail.message' ? e.changes.thread?.[0] : e.model;
      const record = source.records?.[model]?.find((r) => r.id === e.res_id);
      const recCompany = record ? (model === 'res.company' ? record.id : record.company_id) : null;
      const partnerAudit = e.model === 'res.partner' ? partnerAuditMeta(db, e.res_id, next) : null;
      // A vendor price line without a company is shared by every company (Odoo's product_supplierinfo_comp_rule): its
      // history stays unstamped and follows the line's visibility, unless the change moves it from an owning company. Such
      // a row is marked shared, so once the line is deleted its history (deletion included) stays visible to every company.
      const sharedLine = record && OPTIONAL_COMPANY_MODELS.has(model) && sharedCompanyValue(record.company_id);
      const companyId = e.company_id ?? partnerAudit?.company_id ?? (sharedLine ? (Number(e.changes?.company_id?.[0]) || null) : (recCompany || (record && !SHARED_MODELS.has(model) ? 1 : null)));
      const audited = partnerAudit?.audited ? 1 : null;
      const companyIds = partnerAudit?.company_ids?.length ? JSON.stringify(partnerAudit.company_ids) : null;
      logChange.run(at, actor, e.model, e.res_id, e.action, JSON.stringify(e.changes), companyId, audited, companyIds, sharedLine && !companyId ? 1 : null);
    }
  });
  epoch = nextEpoch;
  const transfersChanged = db?.records?.['stock.picking'] !== next.records['stock.picking'];
  const saleMails = full ? [] : saleMailEvents(db, next);
  db = next;
  revision++;
  if (transfersChanged && hasDeliveryMails(db)) setImmediate(runDeliveryMails);
  if (transfersChanged && hasDeliverySms(db)) setImmediate(runDeliverySms);
  if (saleMails.length) setImmediate(runSaleMails, saleMails);
};
/** Log an account-administration step (never a password, hash or key) in the same transaction as the step itself. */
const withAudit = (actor, model, resId, action, changes, step) => {
  sql.exec('BEGIN IMMEDIATE');
  try {
    ownLease();
    const out = step();
    if (out?.changes !== 0) logChange.run(new Date().toISOString(), actor, model, typeof resId === 'function' ? resId(out) : resId ?? 0, action, JSON.stringify(changes), null, null, null, null);
    sql.exec('COMMIT');
    return out;
  } catch (e) {
    sql.exec('ROLLBACK');
    throw e;
  }
};
/** Changes whenever the whole database is replaced (restore, reset): work started before cannot be applied after. */
writeSql("INSERT OR IGNORE INTO kv (key, value) VALUES ('epoch', ?)", String(Date.now()));
let epoch = Number(sql.prepare("SELECT value FROM kv WHERE key = 'epoch'").get().value);
const RESTORED = 'The data was restored while this was running; nothing was saved, reload and try again';
const sameEpoch = (at) => { if (at !== epoch) throw new Error(RESTORED); };
const visitors = createVisitTracker();
/**
 * Live db access for long-running work: get() is the current db, commit(next) applies what changed between the
 * db get() returned and `next` to whatever the db is now, so concurrent edits are never reverted.
 */
const storeFor = (opts, actor = opts.author, view = (d) => d) => {
  let base = view(db);
  let at = epoch;
  return {
    get: () => { base = view(db); at = epoch; return base; },
    commit: (next) => { sameEpoch(at); commitDb(applyDiff(db, diffDb(base, next), opts), { actor }); base = view(db); },
    commitDigitizedBill: (next, id) => { sameEpoch(at); commitDb(applyDigitizedBill(db, base, next, id, opts), { actor }); base = view(db); },
    check: ownLease,
  };
};
if (!db) commitDb(seed(), { full: true, action: 'seed' });
installCustomFields(db.settings?.customFields);

// ---- users & sessions ----
const hashPassword = (password, salt = randomBytes(16).toString('hex')) => ({ salt, hash: scryptSync(password, salt, 64).toString('hex') });
const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 8) throw new Error('Password must be at least 8 characters');
}

/** Store a new password hash and end every session of that user except `keepToken`'s, in one audited transaction. */
function setPassword(userId, password, keepToken = '', actor = 'system') {
  validatePassword(password);
  const { salt, hash } = hashPassword(password);
  withAudit(actor, 'auth.user', userId, 'password', { password: ['***', '***'] }, () => {
    writeSql('UPDATE users SET salt = ?, hash = ? WHERE id = ?', salt, hash, userId);
    writeSql('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', userId, sha256(keepToken));
  });
}

function createUser({ login, name, password, isAdmin = false, apps = '', companies = '' }, actor = 'system') {
  if (!/^[\w.@-]{3,64}$/.test(login ?? '')) throw new Error('Login must be 3-64 letters, digits or . @ - _');
  validatePassword(password);
  const { salt, hash } = hashPassword(password);
  const allowed = parseApps(apps);
  const granted = parseCompanies(companies);
  if (granted && (!granted.length || granted.some((id) => !(db.records['res.company'] ?? []).some((c) => c.id === id)))) throw new Error('Allowed companies: select existing companies');
  const apps_ = allowed?.length ? allowed.join(',') : null;
  const row = { login, name: String(name || login).slice(0, 100), is_admin: isAdmin ? 1 : 0, apps: apps_, companies: granted?.join(',') ?? null };
  const made = withAudit(actor, 'auth.user', (out) => Number(out.lastInsertRowid), 'create', Object.fromEntries(Object.entries(row).map(([k, v]) => [k, [null, v]])),
    () => writeSql('INSERT INTO users (login, name, salt, hash, is_admin, apps, companies) VALUES (?, ?, ?, ?, ?, ?, ?)', login, row.name, salt, hash, row.is_admin, apps_, row.companies));
  return made;
}

if (!sql.prepare('SELECT COUNT(*) AS n FROM users').get().n) {
  const password = process.env.MIZAN_ADMIN_PASSWORD || randomBytes(9).toString('base64url');
  if (process.env.MIZAN_ADMIN_PASSWORD) {
    createUser({ login: 'admin', name: 'Admin', password, isAdmin: true });
    console.info('Created user "admin" with the password from MIZAN_ADMIN_PASSWORD.');
  }
  else {
    // Logs are often shipped elsewhere; keep the generated secret in an owner-only file instead.
    const file = `${DB_PATH}.admin-password`;
    // Never follow or overwrite an existing sidecar, and make the secret retrievable before committing the user.
    const fd = openSync(file, 'wx', 0o600);
    try {
      writeFileSync(fd, `${password}\n`);
      createUser({ login: 'admin', name: 'Admin', password, isAdmin: true });
    } catch (e) {
      closeSync(fd);
      unlinkSync(file);
      throw e;
    }
    closeSync(fd);
    console.info(`Created user "admin". Its generated password is in ${file}; delete that file after signing in.`);
  }
}

function checkPassword(login, password) {
  const user = sql.prepare('SELECT * FROM users WHERE login = ?').get(String(login ?? ''));
  const { hash } = hashPassword(String(password ?? ''), user?.salt ?? 'x'.repeat(32));
  if (!user) return null;
  return timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex')) ? user : null;
}

function sessionUser(req) {
  const token = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  if (!token) return null;
  const row = sql.prepare('SELECT u.*, s.expires FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(sha256(token));
  if (!row || row.expires < Date.now()) return null;
  return userOf(row);
}

/** User owning a "Bearer mzn_…" API key, or null. Keys are stored only as SHA-256 hashes. */
function apiKeyUser(req) {
  const key = /^Bearer (mzn_[\w-]{20,})$/.exec(req.headers.authorization ?? '')?.[1];
  if (!key) return null;
  const keyHash = sha256(key);
  const row = sql.prepare('SELECT u.* FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?').get(keyHash);
  return row ? { ...userOf(row), apiKeyHash: keyHash } : null;
}

// Secure cookies by default in production; MIZAN_SECURE_COOKIE=0 to serve plain HTTP (e.g. LAN), =1 to force.
const SECURE = process.env.MIZAN_SECURE_COOKIE ? process.env.MIZAN_SECURE_COOKIE === '1' : process.env.NODE_ENV === 'production';
const cookie = (value, maxAge) => `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${SECURE ? '; Secure' : ''}`;

// Sessions use opaque random tokens, not a signing secret. Persist a separate key in the existing kv store.
writeSql("INSERT OR IGNORE INTO kv (key, value) VALUES ('website_cookie_secret', ?)", randomBytes(32).toString('hex'));
const PAGE_SECRET = sql.prepare("SELECT value FROM kv WHERE key = 'website_cookie_secret'").get().value;
// Page unlock cookie: a scrypt key bound to the page and its current password, so a password change revokes old cookies.
// Cached per page and password (both server-side), so request cookies never trigger a fresh scrypt run.
const pageTokens = new Map();
const pageToken = (p) => {
  const key = `${p.id} ${p.visibility_password ?? ''}`;
  if (!pageTokens.has(key)) {
    if (pageTokens.size >= 1000) pageTokens.clear(); // ponytail: wholesale reset, an LRU if sites ever hold more pages
    pageTokens.set(key, scryptSync(String(p.visibility_password ?? ''), `${PAGE_SECRET}:${p.id}`, 32).toString('hex'));
  }
  return pageTokens.get(key);
};
// The cookie name carries a keyed hash of the page id, not the record id itself.
const pageCookie = (p) => `mizan_page_${createHash('sha256').update(`${PAGE_SECRET}:${p.id}`).digest('hex').slice(0, 24)}`;
const pageUnlocked = (req, p) => {
  const given = (req.headers.cookie ?? '').split(/;\s*/).find((c) => c.startsWith(`${pageCookie(p)}=`))?.split('=')[1] ?? '';
  return /^[a-f0-9]{64}$/.test(given) && timingSafeEqual(Buffer.from(given), Buffer.from(pageToken(p)));
};
const pageAccess = (req) => (p) => p.visibility === 'password' ? pageUnlocked(req, p) : !!sessionUser(req);
const siteOf = (req) => ({ ...publicSite(db, pageAccess(req)), ...publicBlogSite(db), livechat: livechatInfo(db) });

let cachedImageRevision = -1;
let cachedPublicImages = new Set();
const publicImagesOf = () => {
  if (cachedImageRevision === revision) return cachedPublicImages;
  const site = { ...publicSite(db), ...publicBlogSite(db) };
  const images = [
    ...site.products.map((p) => p.image),
    ...site.categories.map((c) => c.image),
    ...site.appointments.flatMap((a) => [a.image, ...a.staff.map((e) => e.avatar)]),
    ...(site.posts ?? []).map((p) => p.cover),
  ].filter(Boolean);
  cachedPublicImages = new Set(images);
  cachedImageRevision = revision;
  return cachedPublicImages;
};

const readOnlyFor = (u) => (u.isAdmin || !u.apps?.length ? null : readOnlyForApps(u.apps));
/** Models a session/API user may change (null = everything). */
const allowedFor = (u, diff = null) => (u.isAdmin || !u.apps?.length ? null : diff ? scopedWritableModels(u.apps, diff, db) : writableModelsForApps(u.apps));
/** Models on a user's own app menus (null = everything): who may share portal links or run booking operations, never via a relation. */
const menuModelsFor = (u) => (u.isAdmin || !u.apps?.length ? null : menuModelsForApps(u.apps));
/** Models a session/API user may read (null = everything). */
const readableFor = (u) => (u.isAdmin || !u.apps?.length ? null : modelsForApps(u.apps));
/** Company ids a user may work in (null = all). */
const companiesFor = (u) => (u.companies ? new Set(u.companies) : null);
sql.function('audit_visible', (companyId, model, id, changes, grants, companyIds, shared) => {
  if (grants === null) return 1;
  let parsedCompanyIds = null;
  if (companyIds) {
    try { parsedCompanyIds = JSON.parse(companyIds); } catch { /* ignore */ }
  }
  const row = { company_id: companyId, ...(Array.isArray(parsedCompanyIds) ? { company_ids: parsedCompanyIds } : {}), model: model === 'mail.message' ? JSON.parse(changes).thread?.[0] : model, res_id: id, ...(shared === 1 ? { shared: true } : {}) };
  return scopeAuditRows({ ...db, settings: { ...db.settings, allowed_company_ids: JSON.parse(grants) } }, [row]).length;
});
/**
 * The user's own company switcher state, kept to the companies they may use: each user has their own current and
 * selected companies instead of one setting shared by everyone.
 */
const selectionFor = (u) => {
  const granted = companiesFor(u);
  const usable = (db.records['res.company'] ?? []).filter((c) => c.active !== false && visibleTo(granted, 'res.company', c)).map((c) => c.id);
  let saved = null;
  try { saved = JSON.parse(u.selection ?? 'null'); } catch { /* ignore a damaged selection */ }
  const allowed = (saved?.allowed ?? db.settings.allowed_company_ids ?? []).filter((id) => usable.includes(id));
  const current = [saved?.current, db.settings.current_company_id].find((id) => allowed.includes(id)) ?? allowed[0] ?? usable[0] ?? 1;
  return { current_company_id: current, allowed_company_ids: allowed.length ? allowed : [current] };
};
/** Validate a user's company switcher state without storing it; throws when it names a company they may not use. */
const checkSelection = (u, { current_company_id: current, allowed_company_ids: allowed }) => {
  const granted = companiesFor(u);
  if (granted && (!granted.has(current) || !Array.isArray(allowed) || !allowed.every((id) => granted.has(id)))) throw new Error('No access to that company');
  setCompanies(db, { current, allowed });
  return JSON.stringify({ current, allowed: [...new Set(allowed)] });
};
const saveSelection = (u, selection) => {
  writeSql('UPDATE users SET selection = ? WHERE id = ?', selection, u.id);
  u.selection = selection;
};
/** Records a user may read: their apps' models, only their companies' records, and their own company selection. */
const visibleDb = (u, { models = true } = {}) => {
  const allowed = models ? readableFor(u) : null;
  const companies = companiesFor(u);
  const { records: inCompanies } = restrictRecords(db, companies);
  const visibleRecords = {
    ...inCompanies,
    'ir.exports': (inCompanies['ir.exports'] ?? []).filter((record) => record.owner_login === u.login),
    'account.report.filter': (inCompanies['account.report.filter'] ?? []).filter((record) => Boolean(record.is_shared) || record.user_login === u.login),
  };
  const records = allowed ? Object.fromEntries(Object.entries(visibleRecords).filter(([model]) => allowed.has(model))) : visibleRecords;
  const selection = selectionFor(u);
  // A user limited to some companies gets those companies' identity, not the group-wide VAT number and bank account.
  const own = companies && (db.records['res.company'] ?? []).find((c) => c.id === selection.current_company_id);
  const identity = !companies ? {} : {
    company: own?.name ?? db.settings.company, company_vat: own?.vat ?? '', company_iban: '',
    ...(Array.isArray(db.settings.companies) ? { companies: db.settings.companies.filter((c) => companies.has(c.id)) } : {}),
  };
  const visible = {
    ...db,
    records,
    messages: (companies ? scopeAuditRows({ ...db, settings: { ...db.settings, allowed_company_ids: [...companies] } }, db.messages) : db.messages)
      .filter((m) => !allowed || allowed.has(m.model)),
    settings: { ...db.settings, ...identity, ...selection },
  };
  return models && allowed ? redactForApps(visible, u.apps, u.login) : visible;
};
/** The database as a user may read it for server-side work: other companies' records are left out. */
const scopeFor = (u) => (companiesFor(u) ? visibleDb(u, { models: false }) : db);
/** Write options for a user: who they are, what they may change, and in which companies. */
const writeOptions = (u, allowed = allowedFor(u)) => ({ author: u.name, isAdmin: u.isAdmin, login: u.login, allowed, readOnly: readOnlyFor(u), companies: companiesFor(u), readable: readableFor(u), apps: u.apps ?? null, uninstalled: uninstalledModels(db.settings?.uninstalled) });

// ---- rate limit: 10 failures per key (ip+login, or ip for API keys) per 15 minutes ----
// Stored in SQLite so a restart does not reset an attacker's counter.
sql.exec('CREATE TABLE IF NOT EXISTS rate_events (key TEXT NOT NULL, at INTEGER NOT NULL); CREATE INDEX IF NOT EXISTS rate_events_key_at ON rate_events (key, at);');
const WINDOW = 15 * 60 * 1000;
const CHAT_MESSAGES_PER_WINDOW = 30;
const TRACKING_HITS_PER_WINDOW = 300;
const CART_PRICINGS_PER_WINDOW = 120;
const WHATSAPP_HOOKS_PER_WINDOW = 600;
const PAYMENT_WEBHOOKS_PER_WINDOW = 600;
const ACCOUNT_FAILURES_PER_WINDOW = 50;
const VENDOR_BILL_MAIL_PER_WINDOW = 60;
const hits = (k) => sql.prepare('SELECT COUNT(*) AS n FROM rate_events WHERE key = ? AND at > ?').get(k, Date.now() - WINDOW).n;
const tooMany = (k, max = 10) => hits(k) >= max;
const recordFailure = (k) => writeSql('INSERT INTO rate_events (key, at) VALUES (?, ?)', k, Date.now());
const pruneRateEvents = () => {
  try { writeSql('DELETE FROM rate_events WHERE at <= ?', Date.now() - WINDOW); }
  catch (e) { log('warn', 'Rate-event cleanup failed; will retry', { error: e.message }); }
};
pruneRateEvents();
setInterval(pruneRateEvents, WINDOW).unref();
// Behind a reverse proxy set MIZAN_TRUST_PROXY=1 so limits apply per client, not per proxy.
const clientIp = (req) => (process.env.MIZAN_TRUST_PROXY === '1' && String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim()) || req.socket.remoteAddress || '?';

// ---- http helpers ----
// Large JSON answers (the synced database) are gzipped for clients that accept it; level 1 keeps CPU low.
const GZIP_MIN = 8 * 1024;
/** A stored file: raster images inline, anything else as a download so it never renders as a page on this origin. */
function sendBlob(res, row, publicImage) {
  if (!row || (publicImage && !RASTER.test(row.type))) return send(res, 404, { error: 'Not found' });
  const inline = RASTER.test(row.type);
  res.writeHead(200, {
    ...SECURITY_HEADERS, 'Content-Type': inline ? row.type : 'application/octet-stream',
    'Cache-Control': 'private, max-age=31536000, immutable', ...(inline ? {} : { 'Content-Disposition': 'attachment' }),
  });
  res.end(Buffer.from(row.data));
}

const send = (res, status, body, headers = {}) => {
  const text = JSON.stringify(body);
  const head = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...headers };
  if (!res.acceptsGzip || text.length < GZIP_MIN) {
    res.writeHead(status, head);
    return res.end(text);
  }
  gzip(text, { level: zlibConstants.Z_BEST_SPEED }, (err, zipped) => {
    if (err) { res.writeHead(status, head); return res.end(text); }
    res.writeHead(status, { ...head, 'Content-Encoding': 'gzip' });
    res.end(zipped);
  });
};

function readJson(req, limit = MAX_BODY) {
  return new Promise((ok, fail) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { fail(new Error('Request too large')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(new Error('Invalid JSON')); }
    });
    req.on('error', fail);
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'",
};

async function serveStatic(req, res, status = 200, routeHash) {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST + sep) && file !== DIST) return send(res, 403, { error: 'Forbidden' });
  try {
    if (!(await stat(file)).isFile()) throw new Error('dir');
  } catch {
    file = join(DIST, 'index.html'); // SPA fallback
  }
  try {
    let body = await readFile(file);
    const fallback = file === join(DIST, 'index.html');
    const headers = { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', ...SECURITY_HEADERS, 'Cache-Control': fallback ? 'no-cache' : cacheControl(path), Vary: 'Accept-Encoding' };
    if (extname(file) === '.html' && routeHash) {
      const script = `if (!location.hash) location.hash = ${JSON.stringify(routeHash).replace(/</g, '\\u003c')};`;
      body = body.toString().replace('</head>', `<script>${script}</script></head>`);
      headers['Content-Security-Policy'] += `; script-src 'self' 'sha256-${createHash('sha256').update(script).digest('base64')}'`;
      headers['Cache-Control'] = 'no-store';
    }
    const encoded = encodeBody(file, body, req.headers['accept-encoding'], !fallback && isImmutable(path) && !routeHash);
    if (encoded.encoding) headers['Content-Encoding'] = encoded.encoding;
    res.writeHead(status, headers);
    res.end(encoded.body);
  } catch {
    send(res, 404, { error: 'Run "npm run build" first' });
  }
}

// ---- routes ----
/** Public base URL for links in emails: MIZAN_PUBLIC_URL, else this request's host. */
// A configured address is cut to origin + path, so a query or fragment in it cannot break the links built on it.
const configuredBase = () => { try { const u = new URL(process.env.MIZAN_PUBLIC_URL); return ['http:', 'https:'].includes(u.protocol) ? `${u.origin}${u.pathname.replace(/\/$/, '')}` : ''; } catch { return ''; } };
const baseUrlOf = (req) => configuredBase() || `${SECURE ? 'https' : 'http'}://${req.headers.host ?? `localhost:${PORT}`}`;
// The customer's order link carries its access token, so it is built on the configured address only, never on a
// request's Host header; without one the email goes out with no link.
const orderPortalUrl = () => {
  const base = configuredBase();
  return base ? (order) => `${base}${portal.portalUrl('sale.order', order)}` : undefined;
};
// No Host allow-list exists: crawler URLs are relative unless the operator configured MIZAN_PUBLIC_URL.
const websiteOrigin = () => {
  try { const url = new URL(process.env.MIZAN_PUBLIC_URL); return ['http:', 'https:'].includes(url.protocol) ? url.origin : ''; } catch { return ''; }
};

async function api(req, res, path) {
  const ip = clientIp(req);
  if (path.startsWith('/api/public/mail/') && ['GET', 'POST'].includes(req.method)) {
    if (hits(`track:${ip}`) >= TRACKING_HITS_PER_WINDOW) return send(res, 429, { error: 'Too many requests' });
    recordFailure(`track:${ip}`);
    const out = trackingResponse(db, path, undefined, req.method);
    if (!out) return send(res, 404, { error: 'Not found' });
    if (out.db && out.db !== db) commitDb(applyDiff(db, diffDb(db, out.db), { author: 'Mailing tracker', isAdmin: false, allowed: new Set(['mailing.trace', 'mailing.mailing', 'mailing.contact', 'mail.blacklist']) }), { actor: 'public' });
    res.writeHead(out.status, out.headers);
    return res.end(out.body);
  }
  // Twilio inbound SMS: signed form POST; a STOP reply blacklists the sender.
  if (path === SMS_PATH && req.method === 'POST') {
    if (hits(`sms:${ip}`) >= WHATSAPP_HOOKS_PER_WINDOW) return send(res, 429, { error: 'Too many requests' });
    recordFailure(`sms:${ip}`);
    let raw;
    try { raw = await readRaw(req, MAX_WEBHOOK_BODY); } catch { return send(res, 413, { error: 'Request too large' }); }
    const out = smsInbound(ENV, db, raw, req.headers['x-twilio-signature']);
    if (out.db && out.db !== db) commitDb(applyDiff(db, diffDb(db, out.db), SMS_WRITE));
    res.writeHead(out.status, { ...SECURITY_HEADERS, ...out.headers });
    return res.end(out.body);
  }
  // WhatsApp Cloud API webhook: verification token on GET, HMAC-signed raw body on POST; Meta retries on non-2xx.
  if (path === '/api/public/whatsapp/webhook' && ['GET', 'POST'].includes(req.method)) {
    if (hits(`whatsapp:${ip}`) >= WHATSAPP_HOOKS_PER_WINDOW) return send(res, 429, { error: 'Too many requests' });
    recordFailure(`whatsapp:${ip}`);
    if (req.method === 'GET') {
      const out = verifyWebhook(ENV, new URL(req.url, 'http://x').searchParams);
      res.writeHead(out.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(out.body);
    }
    let raw;
    try { raw = await readRaw(req, MAX_WEBHOOK_BODY); } catch { return send(res, 413, { error: 'Request too large' }); }
    const out = handleWebhook(ENV, db, raw, req.headers['x-hub-signature-256']);
    if (out.db && out.db !== db) commitDb(applyDiff(db, diffDb(db, out.db), WEBHOOK_WRITE), { actor: 'whatsapp' });
    return send(res, out.status, out.body);
  }
  if (path === '/api/public/site' && req.method === 'GET') return send(res, 200, siteOf(req));
  // Only declared images exposed by the visitor's current public payload may be downloaded.
  const imagePath = /^\/api\/public\/image\/([0-9a-f]{32})$/.exec(path);
  if (imagePath && req.method === 'GET') {
    if (!publicImagesOf().has(path)) return send(res, 404, { error: 'Not found' });
    return sendBlob(res, blobs.get(imagePath[1]), true);
  }
  // Blog posts and forum threads: GET counts the visit; visitor posts wait for validation, votes count once per client.
  const blogRead = /^\/api\/public\/(blog|forum)\/(\d+)$/.exec(path);
  if (blogRead && req.method === 'GET') {
    // A visitor counts once per post per hour, so reloads and bots cannot turn reads into a stream of saves.
    // The key uses the numeric id (so /1 and /01 are one post) and is remembered only once the visit is saved.
    const key = visitKey(ip, blogRead[1], blogRead[2]);
    const read = blogRead[1] === 'blog' ? publicBlogPost : publicForumThread;
    const out = read(db, blogRead[2], { count: !visitors.seen(key) });
    if (out.db) { commitDb(out.db, { actor: 'public', audit: false }); visitors.mark(key); }
    return send(res, out.status, out.body);
  }
  const forumRoutes = { '/api/public/forum/ask': publicAsk, '/api/public/forum/answer': publicAnswer, '/api/public/forum/vote': publicVote };
  if (forumRoutes[path] && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    const limitKey = path.endsWith('/vote') ? `vote:${ip}` : `forum:${ip}`;
    if (tooMany(limitKey)) return send(res, 429, { error: 'Too many requests, try again later' });
    recordFailure(limitKey); // counts every post or vote: max 10 per client per 15 minutes
    const body = await readJson(req);
    const out = forumRoutes[path](db, body, ip);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  if (path === '/api/iot/ingest' && req.method === 'POST') {
    if (tooMany(`iot:${ip}`)) return send(res, 429, { error: 'Too many failed attempts' });
    const token = /^Bearer (iot_[\w-]{20,})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token) { recordFailure(`iot:${ip}`); return send(res, 401, { error: 'Unknown device token' }); }
    const body = await readJson(req).catch(() => null);
    if (!body) { recordFailure(`iot:${ip}`); return send(res, 400, { error: 'Invalid JSON' }); }
    const next = ingestIot(db, token, body);
    if (!next) { recordFailure(`iot:${ip}`); return send(res, 401, { error: 'Unknown device token' }); }
    commitDb(applyDiff(db, diffDb(db, next), { author: 'IoT', isAdmin: false }), { actor: 'iot' });
    return send(res, 200, { ok: true });
  }
  if (path === '/api/public/apply' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (tooMany(`apply:${ip}`)) return send(res, 429, { error: 'Too many applications, try again later' });
    recordFailure(`apply:${ip}`);
    const body = await readJson(req);
    const out = publicApply(db, body);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  // Event registrations and appointment bookings: same CSRF header and per-client limit as job applications.
  const publicForms = { '/api/public/register': publicRegister, '/api/public/book': publicBook };
  if (publicForms[path] && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (tooMany(`form:${ip}`)) return send(res, 429, { error: 'Too many requests, try again later' });
    recordFailure(`form:${ip}`);
    const body = await readJson(req);
    const out = publicForms[path](db, body);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  // Live chat: starts count like public forms; messages, polls and ratings are limited on wrong tokens.
  if (path === '/api/public/livechat/start' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (tooMany(`chat:${ip}`)) return send(res, 429, { error: 'Too many requests, try again later' });
    recordFailure(`chat:${ip}`);
    const body = await readJson(req);
    const out = livechatStart(db, body);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  const chatRoutes = { 'POST /api/public/livechat/message': livechatMessage, 'POST /api/public/livechat/rate': livechatRate, 'GET /api/public/livechat/poll': livechatPoll };
  const chatRoute = chatRoutes[`${req.method} ${path}`];
  if (chatRoute) {
    if (req.method === 'POST' && req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (tooMany(`chatauth:${ip}`)) return send(res, 429, { error: 'Too many failed attempts' });
    const input = req.method === 'GET' ? new URL(req.url, 'http://x').searchParams : await readJson(req);
    if (path.endsWith('/message')) {
      const key = `chatmsg:${Number(input?.sessionId) || 0}`;
      if (hits(key) >= CHAT_MESSAGES_PER_WINDOW) return send(res, 429, { error: 'You are sending messages too fast, please wait a moment' });
      recordFailure(key);
    }
    const out = chatRoute(db, input);
    if (out.denied) recordFailure(`chatauth:${ip}`);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  if (path === '/api/public/order' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (tooMany(`order:${ip}`)) return send(res, 429, { error: 'Too many orders, try again later' });
    recordFailure(`order:${ip}`); // counts every order: max 10 per client per 15 minutes
    const body = await readJson(req);
    const out = publicOrder(db, body);
    if (out.db) commitDb(out.db, { actor: 'public' });
    return send(res, out.status, out.body);
  }
  // Cart prices are read-only (computed server-side); order status is limited on wrong tokens like live chat.
  if (path === '/api/public/cart' && req.method === 'POST') {
    if (req.headers['x-requested-with'] !== 'mizan') return send(res, 403, { error: 'Missing CSRF header' });
    if (hits(`cart:${ip}`) >= CART_PRICINGS_PER_WINDOW) return send(res, 429, { error: 'Too many requests, try again later' });
    recordFailure(`cart:${ip}`);
    const body = await readJson(req);
    const out = publicCart(db, body);
    return send(res, out.status, out.body);
  }
  const slotsRoute = /^\/api\/public\/appointment\/(\d+)\/slots$/.exec(path);
  if (slotsRoute && req.method === 'GET') {
    if (hits(`slots:${ip}`) >= CART_PRICINGS_PER_WINDOW) return send(res, 429, { error: 'Too many requests, try again later' });
    recordFailure(`slots:${ip}`);
    const out = publicSlots(db, slotsRoute[1], new URL(req.url, 'http://x').searchParams);
    return send(res, out.status, out.body);
  }
  if (path === '/api/public/order-status' && req.method === 'GET') {
    if (tooMany(`orderstatus:${ip}`)) return send(res, 429, { error: 'Too many failed attempts' });
    const out = publicOrderStatus(db, new URL(req.url, 'http://x').searchParams);
    if (out.denied) recordFailure(`orderstatus:${ip}`);
    return send(res, out.status, out.body);
  }
  const payWebhook = /^\/api\/payment\/webhook\/([a-z0-9_-]{1,32})$/.exec(path);
  if (payWebhook) {
    return routePaymentWebhook({
      req,
      res,
      providerCode: payWebhook[1],
      ip,
      hits,
      tooMany,
      recordFailure,
      maxPerWindow: PAYMENT_WEBHOOKS_PER_WINDOW,
      send,
      getDb: () => db,
      commitDb,
      readRaw,
      env: ENV,
      log,
    });
  }
  if (path.startsWith('/api/v1/')) {
    // Bearer-token API: no cookies involved, so no CSRF exposure; rate-limit failed keys like logins.
    if (tooMany(`key:${ip}`)) return send(res, 429, { error: 'Too many attempts, try again later' });
    const keyUser = apiKeyUser(req);
    if (!keyUser) { recordFailure(`key:${ip}`); return send(res, 401, { error: 'Invalid or missing API key' }); }
    if (path === '/api/v1/vendor-bill-mail') {
      if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' });
      const mailLimitKey = `vbm:${keyUser.apiKeyHash}`;
      if (hits(mailLimitKey) >= VENDOR_BILL_MAIL_PER_WINDOW) return send(res, 429, { error: 'Too many requests, try again later' });
      recordFailure(mailLimitKey);
      const preAllowed = allowedFor(keyUser);
      if (readOnlyFor(keyUser)?.has('account.move') || (preAllowed && !preAllowed.has('account.move'))) return send(res, 403, { error: 'Forbidden' });
      const idemKey = String(req.headers['idempotency-key'] ?? '');
      if (!idemKey.trim()) return send(res, 400, { error: 'Idempotency-Key is required' });
      if (idemKey.length > IDEMPOTENCY_KEY_MAX) return send(res, 400, { error: 'Idempotency-Key is too long' });
      const observedEpoch = epoch;
      const body = await readJson(req);
      if (epoch !== observedEpoch) return send(res, 409, { error: RESTORED });
      const freshUser = apiKeyUser(req);
      if (!freshUser || freshUser.id !== keyUser.id) return send(res, 401, { error: 'Invalid or missing API key' });
      const freshAllowed = allowedFor(freshUser);
      if (readOnlyFor(freshUser)?.has('account.move') || (freshAllowed && !freshAllowed.has('account.move'))) return send(res, 403, { error: 'Forbidden' });
      const out = handleVendorBillMail({
        db,
        normalized: normalizeVendorBillMailInput(body),
        idempotencyKey: idemKey,
        writeOpts: writeOptions(freshUser, freshAllowed),
        companies: companiesFor(freshUser),
        epoch: observedEpoch,
        log,
        lookupIdempotency: (key) => {
          writeSql('DELETE FROM idempotency WHERE created < ?', Date.now() - IDEMPOTENCY_TTL_MS);
          return sql.prepare('SELECT model, record_id, response FROM idempotency WHERE user_id = ? AND key = ?').get(freshUser.id, key);
        },
        commit: (next, getReceipt, commitEpoch) => {
          sameEpoch(commitEpoch);
          commitDb(next, {
            actor: `api:${freshUser.login}`,
            alongside: () => {
              const receipt = getReceipt();
              writeSql(
                'INSERT INTO idempotency (user_id, key, model, record_id, created, response) VALUES (?, ?, ?, ?, ?, ?)',
                freshUser.id,
                receipt.key,
                receipt.model,
                receipt.recordId,
                Date.now(),
                receipt.response,
              );
            },
          });
        },
      });
      return send(res, out.status, out.body);
    }
    const body = ['POST', 'PATCH'].includes(req.method) ? await readJson(req) : null;
    // A retried create with the same Idempotency-Key returns the record made the first time.
    const idemKey = req.method === 'POST' ? String(req.headers['idempotency-key'] ?? '') : '';
    if (idemKey.length > IDEMPOTENCY_KEY_MAX) return send(res, 400, { error: 'Idempotency-Key is too long' });
    if (idemKey && !/^\/api\/v1\/[^/]+$/.test(path)) return send(res, 404, { error: 'Idempotency-Key requires a collection create route' });
    if (idemKey) {
      writeSql('DELETE FROM idempotency WHERE created < ?', Date.now() - IDEMPOTENCY_TTL_MS);
      const prior = sql.prepare('SELECT model, record_id, response FROM idempotency WHERE user_id = ? AND key = ?').get(keyUser.id, idemKey);
      if (prior && prior.model !== path.split('/')[3]) return send(res, 422, { error: 'Idempotency-Key was already used for another model' });
      if (prior) {
        const access = handleApi({ method: 'GET', path, query: new URLSearchParams('limit=1'), db: visibleDb(keyUser), user: keyUser, allowed: allowedFor(keyUser) });
        if (access.status !== 200) return send(res, access.status, access.body);
        const original = prior.response ? JSON.parse(prior.response) : read(visibleDb(keyUser), prior.model, prior.record_id);
        if (!original || !visibleTo(companiesFor(keyUser), prior.model, original, db)) return send(res, 404, { error: 'Not found' });
        return send(res, 200, original);
      }
    }
    // Reads see what the web client sees; writes are checked against the stricter write set.
    const reading = req.method === 'GET';
    const out = handleApi({ method: req.method, path, query: new URL(req.url, 'http://x').searchParams, body, db: reading ? visibleDb(keyUser) : db, user: keyUser, allowed: reading ? readableFor(keyUser) : allowedFor(keyUser), readOnly: readOnlyFor(keyUser), companies: companiesFor(keyUser), company: selectionFor(keyUser).current_company_id, readable: readableFor(keyUser) });
    if (out.db) commitDb(out.db, { actor: `api:${keyUser.login}`, alongside: () => {
      if (idemKey && out.status === 201) writeSql('INSERT INTO idempotency (user_id, key, model, record_id, created, response) VALUES (?, ?, ?, ?, ?, ?)', keyUser.id, idemKey, path.split('/')[3], out.body.id, Date.now(), JSON.stringify(out.body));
    } });
    return send(res, out.status, out.body);
  }
  // CSRF: state-changing calls must be JSON with a custom header (not sendable by cross-site forms).
  if (req.method !== 'GET' && (req.headers['x-requested-with'] !== 'mizan' || !String(req.headers['content-type']).startsWith('application/json'))) {
    return send(res, 403, { error: 'Missing CSRF header' });
  }
  if (path === '/api/login' && req.method === 'POST') {
    const { login, password } = await readJson(req);
    const account = sha256(String(login ?? '')); // Match the case-sensitive, full login without storing unbounded input.
    const limitKey = `login:${ip}:${account}`;
    // A per-account ceiling also slows attacks spread over many IPs; it is higher so one attacker cannot lock the user out quickly.
    const accountKey = `login-account:${account}`;
    if (tooMany(limitKey) || hits(accountKey) >= ACCOUNT_FAILURES_PER_WINDOW) return send(res, 429, { error: 'Too many attempts, try again later' });
    const user = checkPassword(login, password);
    if (!user) { recordFailure(limitKey); recordFailure(accountKey); return send(res, 401, { error: 'Wrong login or password' }); }
    const token = randomBytes(32).toString('base64url');
    writeSql('INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)', sha256(token), user.id, Date.now() + SESSION_DAYS * 864e5);
    return send(res, 200, { id: user.id, login: user.login, name: user.name, isAdmin: !!user.is_admin, apps: parseApps(user.apps) }, { 'Set-Cookie': cookie(token, SESSION_DAYS * 86400) });
  }

  const user = sessionUser(req);
  if (!user) return send(res, 401, { error: 'Not logged in' });

  if (path === '/api/session' && req.method === 'GET') {
    const status = integrationStatus();
    return send(res, 200, { ...user, selection: undefined, canReset: user.isAdmin && RESET_ALLOWED, smtp: !!SMTP, integrations: { ...status, ...(status.eta ? { eta_env: etaConfig(ENV).apiUrl } : {}), ...(status.flick ? { flick_env: flickConfig(ENV).env } : {}), smtp: !!SMTP } });
  }
  const action = ACTIONS[path];
  if (action && req.method === 'POST') {
    if (action.need && !{ ...integrationStatus(), smtp: !!SMTP }[action.need]) return send(res, 400, { error: `The ${action.need} integration is not configured` });
    if (action.admin && !user.isAdmin) return send(res, 403, { error: 'Admins only' });
    if (action.apps && !user.isAdmin && user.apps && !action.apps.some((app) => user.apps.includes(app))) return send(res, 403, { error: 'Inventory or Barcode access is required' });
    const body = await readJson(req);
    const model = action.model(body);
    const allowed = allowedFor(user);
    if (allowed && !allowed.has(model)) return send(res, 403, { error: `No access to ${model}` });
    try {
      const snapshot = scopeFor(user);
      const at = epoch;
      const storeAllowed = allowed && action.extra ? new Set([...allowed, ...action.extra]) : allowed;
      const out = await action.run(body, user, storeFor(writeOptions(user, storeAllowed), user.login, () => scopeFor(user)), snapshot);
      // Changes made by integrations go through the same validation as client edits, applied on top of edits made meanwhile.
      sameEpoch(at);
      if (out.db) commitDb(applyDiff(db, diffDb(snapshot, out.db), writeOptions(user, storeAllowed)), { actor: user.login });
      return send(res, 200, { ok: true, message: out.message, text: out.text });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if ((path === '/api/mail/document' || path === '/api/mail/mailing' || path === '/api/mail/followup' || path === '/api/mail/statement') && req.method === 'POST') {
    if (!SMTP) return send(res, 400, { error: 'Email is not configured (MIZAN_SMTP_HOST / MIZAN_SMTP_FROM)' });
    if (Number(req.headers['content-length']) > MAX_BODY) {
      req.resume();
      return send(res, 413, { error: 'Request too large' });
    }
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return send(res, e.message === 'Request too large' ? 413 : 400, { error: e.message });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Invalid JSON' });
    const model = path.endsWith('mailing') ? 'mailing.mailing' : (path.endsWith('followup') || path.endsWith('statement')) ? 'res.partner' : String(body.model ?? '');
    if ((path.endsWith('followup') || path.endsWith('statement')) && allowedFor(user) && !allowedFor(user).has('account.move')) return send(res, 403, { error: 'No access to account.move' });
    const allowed = allowedFor(user);
    if (allowed && !allowed.has(model)) return send(res, 403, { error: `No access to ${model}` });
    let delivered = false;
    // Captured before queueing: a restore that lands while this request waits for the document lock must still be seen.
    const at = epoch;
    try {
      const baseUrl = baseUrlOf(req);
      const runMail = async () => {
        if (at !== epoch) return send(res, 409, { error: RESTORED });
        const snapshot = path.endsWith('statement') ? visibleDb(user, { models: false }) : scopeFor(user);
        const out = path.endsWith('mailing')
          ? await sendMailing(SMTP, storeFor(writeOptions(user, allowed), user.login, () => scopeFor(user)), body, baseUrl)
          : path.endsWith('statement')
            ? await sendCustomerStatement(SMTP, snapshot, body)
            : path.endsWith('followup')
            ? await sendFollowUp(SMTP, snapshot, user, { partnerId: body.partnerId, companyId: body.companyId, ...(body.joinInvoices !== undefined ? { joinInvoices: Boolean(body.joinInvoices) } : {}), ...(body.pendingLetter !== undefined ? { pendingLetter: Boolean(body.pendingLetter) } : {}) }, undefined, writeOptions(user, allowed))
            : await sendDocument(SMTP, snapshot, user, body, { blobs, writeOptions: writeOptions(user, allowed), readable: readableFor(user), portalUrl: orderPortalUrl() });
        delivered = Boolean(out.db);
        if (!out.db) return send(res, out.status, out.body);
        if (at !== epoch) return send(res, 409, { error: 'The email was sent, but the data was restored meanwhile, so the send was not recorded', delivered: true });
        const stored = recordSent(db, snapshot, out.db, writeOptions(user, allowed), { document: body, reconcile: out.reconcile, pendingBlob: out.pendingBlob });
        // The generated PDF is written in the same transaction as the invoice that keeps its reference.
        commitDb(stored.db, { actor: user.login, alongside: () => { if (stored.keptBlob) blobs.put(stored.keptBlob.type, stored.keptBlob.bytes, stored.keptBlob.id); } });
        return send(res, out.status, stored.notice ? { ...out.body, message: stored.notice } : out.body);
      };
      return path === '/api/mail/document' && model === 'account.move'
        ? await withDocumentSendLock(model, body.id, runMail)
        : await runMail();
    } catch (e) {
      delivered ||= Boolean(e.delivered);
      return send(res, 502, { error: delivered ? `The email was sent, but its status could not be recorded: ${e.message}` : `Email could not be sent: ${e.message}`, ...(delivered ? { delivered: true } : {}) });
    }
  }
  if (path === '/api/report/pdf' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req);
    } catch (e) {
      return send(res, e.message === 'Request too large' ? 413 : 400, { error: e.message });
    }
    const report = String(body?.report ?? '');
    if (!REPORT_PDF_KINDS.includes(report)) return send(res, 400, { error: 'Unknown report' });
    const selection = selectionFor(user);
    // A PDF covers one company, or every company the screen aggregates for the "All companies" selection.
    const scopeIds = Array.isArray(body?.company_ids)
      ? body.company_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
      : null;
    if (scopeIds && (!scopeIds.length || scopeIds.some((id) => !selection.allowed_company_ids.includes(id)))) {
      return send(res, 403, { error: 'No access to that company' });
    }
    const requested = scopeIds
      ? null
      : (body?.company_id == null ? selection.current_company_id : Number(body.company_id));
    // The report may only cover a company the user may work in.
    if (!scopeIds && (!Number.isSafeInteger(requested) || !selection.allowed_company_ids.includes(requested))) {
      return send(res, 403, { error: 'No access to that company' });
    }
    const allowed = allowedFor(user);
    if (allowed && !allowed.has('account.move')) return send(res, 403, { error: 'No access to account.move' });
    if (report === 'snapshot' && readableFor(user) && !readableFor(user).has('account.report.snapshot')) return send(res, 403, { error: 'No access to account.report.snapshot' });
    // An annual report may only be exported for a company the user may work in.
    if (body.annualReportId != null) {
      const record = read(scopeFor(user), 'audit.report', Number(body.annualReportId));
      if (!record) return send(res, 404, { error: 'Record not found' });
      if (!selection.allowed_company_ids.includes(record.company_id ?? 1)) {
        return send(res, 403, { error: 'No access to that company' });
      }
    }
    let scope = scopeFor(user);
    if (scopeIds) {
      // The consolidated PDF covers the requested companies only, like the report on the screen.
      scope = {
        ...scope,
        records: restrictRecords(scope, new Set(scopeIds)).records,
        settings: { ...scope.settings, allowed_company_ids: scopeIds },
      };
    }
    try {
      const snapshot = report === 'snapshot' ? read(scope, 'account.report.snapshot', Number(body.snapshotId)) : null;
      if (report === 'snapshot' && !snapshotPdfScopeMatches(snapshot, requested, scopeIds, selection.allowed_company_ids)) return send(res, 404, { error: 'Record not found' });
      const table = snapshot ? snapshotReportTable(snapshot, read(scope, 'res.company', snapshot.company_id)) : buildReportTable(scope, {
        report,
        from: body.from ? String(body.from) : '',
        to: body.to ? String(body.to) : '',
        companyId: requested,
        companyIds: scopeIds,
        analyticAccountIds: Array.isArray(body.analyticAccountIds) ? body.analyticAccountIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : [],
        budgetIds: Array.isArray(body.budgetIds) ? body.budgetIds.filter((id) => (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) || (typeof id === 'string' && /^fin:[1-9]\d*$/.test(id))).slice(0, 100) : [],
        includeUnposted: Boolean(body.includeUnposted),
        reviewMode: body.reviewMode === 'all' ? 'all' : undefined,
        partnerIds: Array.isArray(body.partnerIds) ? body.partnerIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : null,
        unreconciledOnly: Boolean(body.unreconciledOnly),
        partnerKind: ['receivable', 'payable', 'both'].includes(body.partnerKind) ? body.partnerKind : 'receivable',
        agingInterval: Number(body.agingInterval) || 30,
        agingBasis: body.agingBasis === 'base_on_invoice_date' ? 'base_on_invoice_date' : 'base_on_maturity_date',
        annualReportId: body.annualReportId == null ? null : Number(body.annualReportId),
        reportId: body.reportId == null || body.reportId === '' ? null : Number(body.reportId),
        sectionId: body.sectionId == null || body.sectionId === '' ? null : Number(body.sectionId),
        groupId: body.groupId == null || body.groupId === '' ? null : Number(body.groupId),
        hideZeroLines: Boolean(body.hideZeroLines),
        includeZeroRows: Boolean(body.includeZeroRows),
        groupByPartner: Boolean(body.groupByPartner),
        cashBasis: Boolean(body.cashBasis),
        fiscalPositionId: body.fiscalPositionId ? String(body.fiscalPositionId) : null,
        ledgerCompanyId: body.ledgerCompanyId == null ? null : Number(body.ledgerCompanyId),
        periods: Array.isArray(body.periods)
          ? body.periods
            .map((entry) => ({ from: String(entry?.from ?? ''), to: String(entry?.to ?? ''), label: String(entry?.label ?? '') }))
            .slice(0, 12)
          : null,
        journalIds: Array.isArray(body.journalIds) ? body.journalIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0) : null,
        lang: body.lang === 'ar' ? 'ar' : 'en',
      });
      const pdf = await renderReportPdf({
        title: table.title,
        subtitle: table.subtitle,
        filters: table.filters,
        columns: table.columns,
        rows: table.rows,
        ...(table.split ? { split: table.split } : {}),
        company: table.company,
        lang: body.lang === 'ar' ? 'ar' : 'en',
      });
      const filename = `${String(table.title || report).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'report'}.pdf`;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'no-store',
      });
      return res.end(pdf);
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  const sessionToken = (req.headers.cookie ?? '').match(new RegExp(`${COOKIE}=([^;]+)`))?.[1] ?? '';
  if (path === '/api/password' && req.method === 'POST') {
    const { current, password } = await readJson(req);
    const limitKey = `password:${user.id}`;
    if (tooMany(limitKey)) return send(res, 429, { error: 'Too many attempts, try again later' });
    if (!checkPassword(user.login, current)) { recordFailure(limitKey); return send(res, 403, { error: 'Current password is wrong' }); }
    try { setPassword(user.id, password, sessionToken, user.login); } catch (e) { return send(res, 400, { error: e.message }); }
    return send(res, 200, { ok: true });
  }
  if (path === '/api/sessions/revoke' && req.method === 'POST') {
    withAudit(user.login, 'auth.user', user.id, 'revoke_sessions', { sessions: ['others', null] },
      () => writeSql('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?', user.id, sha256(sessionToken)));
    return send(res, 200, { ok: true });
  }
  if (path === '/api/logout' && req.method === 'POST') {
    if (sessionToken) writeSql('DELETE FROM sessions WHERE token_hash = ?', sha256(sessionToken));
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('', 0) });
  }
  const blobPath = /^\/api\/blob\/([0-9a-f]{32})$/.exec(path);
  if (blobPath && req.method === 'GET') {
    // Use the same model, company and field visibility as GET /api/db before returning bytes.
    if (!referencesBlob(visibleDb(user), blobPath[1])) return send(res, 404, { error: 'Not found' });
    return sendBlob(res, blobs.get(blobPath[1]), false);
  }
  const stamp = () => ({ 'X-Mizan-Epoch': String(epoch) });
  if (path === '/api/db' && req.method === 'GET') {
    // The visible part depends on the user's apps, so the tag names the user as well as the revision.
    const tag = `"${startedAt}-${revision}-${sha256(JSON.stringify([user.id, user.apps, user.isAdmin, user.companies, user.selection]))}"`;
    if (req.headers['if-none-match'] === tag) { res.writeHead(304, { ETag: tag, ...stamp(), 'Cache-Control': 'no-store' }); return res.end(); }
    return send(res, 200, visibleDb(user), { ETag: tag, ...stamp() });
  }
  // Audit log: admins only, newest first, optionally narrowed to one model or one record.
  if (path === '/api/audit' && req.method === 'GET') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    const q = new URL(req.url, 'http://x').searchParams;
    const limit = Math.min(Math.max(Number(q.get('limit')) || 100, 1), 1000);
    // Newest first; pass the last id received as `before` for the next, older page.
    const before = q.has('before') ? Number(q.get('before')) : null;
    if (before !== null && !Number.isSafeInteger(before)) return send(res, 400, { error: 'before must be an audit entry id' });
    const id = q.has('id') ? Number(q.get('id')) : null;
    if (q.has('id') && (!/^\d+$/.test(q.get('id')) || !Number.isSafeInteger(id))) return send(res, 400, { error: 'id must be a nonnegative record id' });
    let recordId = id;
    if (q.has('record')) {
      const raw = q.get('record').trim().replace(/^#/, '');
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return send(res, 400, { error: 'record must be a nonnegative record id' });
      }
      recordId = Number(raw);
    } else if (q.has('res_id')) {
      const raw = q.get('res_id').trim().replace(/^#/, '');
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        return send(res, 400, { error: 'res_id must be a nonnegative record id' });
      }
      recordId = Number(raw);
    }
    const granted = companiesFor(user);
    const selected = q.get('selected') === '1' ? selectionFor(user).allowed_company_ids.filter((company) => !granted || granted.has(company)) : user.companies;
    const filterCompanies = granted ? (selected ? new Set(selected) : granted) : null;
    const isKnownAuditModel = (m) => Object.hasOwn(models, m) || ['mail.message', 'auth.user', 'auth.api_key', 'settings', '*'].includes(m);
    let singleModel = null;
    if (q.has('model')) {
      const raw = q.get('model').trim();
      if (!raw || !isKnownAuditModel(raw)) {
        return send(res, 400, { error: `Unknown audit model: ${raw}` });
      }
      singleModel = raw;
    }
    let modelList = [];
    if (q.has('models')) {
      const parts = q.get('models').split(',').map((m) => m.trim());
      if (!parts.length || parts.some((m) => !m)) return send(res, 400, { error: 'models must be a non-empty comma-separated list' });
      if (parts.length > MAX_AUDIT_MODELS) return send(res, 400, { error: `At most ${MAX_AUDIT_MODELS} models allowed` });
      const unknown = parts.find((m) => !isKnownAuditModel(m));
      if (unknown) return send(res, 400, { error: `Unknown audit model: ${unknown}` });
      modelList = [...new Set(parts)];
    }
    const actor = (q.get('user') ?? q.get('actor') ?? '').trim() || null;
    const fromRaw = (q.get('date_from') ?? q.get('from') ?? '').trim() || null;
    let dateFrom = null;
    if (fromRaw) {
      dateFrom = parseAuditDateBound(fromRaw);
      if (!dateFrom) return send(res, 400, { error: 'date_from must be a valid date or timestamp' });
    }
    const toRaw = (q.get('date_to') ?? q.get('to') ?? '').trim() || null;
    let dateTo = null;
    if (toRaw) {
      dateTo = parseAuditDateBound(toRaw);
      if (!dateTo) return send(res, 400, { error: 'date_to must be a valid date or timestamp' });
    }
    if (dateFrom && dateTo && dateFrom.startMs > dateTo.endMs) {
      return send(res, 400, { error: 'date_from must be before or equal to date_to' });
    }
    const fieldParam = (q.get('field') ?? q.get('field_changed') ?? '').trim() || null;
    const fieldCandidates = [];
    if (fieldParam) {
      const lower = fieldParam.toLowerCase();
      const matched = new Set();
      for (const m of Object.values(models)) {
        for (const [k, f] of Object.entries(m.fields ?? {})) {
          if (k.toLowerCase().includes(lower) || f?.label?.toLowerCase().includes(lower)) {
            matched.add(k.toLowerCase());
          }
        }
      }
      fieldCandidates.push(...matched);
    }

    const conditions = [];
    const params = [];
    if (singleModel) {
      conditions.push('model = ?');
      params.push(singleModel);
    } else if (modelList.length) {
      conditions.push(`model IN (${modelList.map(() => '?').join(',')})`);
      params.push(...modelList);
    }
    if (recordId !== null) {
      conditions.push('res_id = ?');
      params.push(recordId);
    }
    if (before !== null) {
      conditions.push('id < ?');
      params.push(before);
    }
    if (actor) {
      conditions.push('INSTR(LOWER(actor), LOWER(?)) > 0');
      params.push(actor);
    }
    if (dateFrom) {
      if (dateFrom.type === 'date') {
        conditions.push('substr(at, 1, 10) >= ?');
        params.push(dateFrom.raw);
      } else {
        conditions.push('at >= ?');
        params.push(dateFrom.iso);
      }
    }
    if (dateTo) {
      if (dateTo.type === 'date') {
        conditions.push('substr(at, 1, 10) <= ?');
        params.push(dateTo.raw);
      } else {
        conditions.push('at <= ?');
        params.push(dateTo.iso);
      }
    }
    if (fieldParam) {
      const lowerField = fieldParam.toLowerCase();
      const subConds = [
        'INSTR(LOWER(changes), ?) > 0',
        'INSTR(LOWER(action), ?) > 0',
      ];
      const subParams = [lowerField, lowerField];
      if (fieldCandidates.length) {
        subConds.push(`(json_valid(changes) AND EXISTS (SELECT 1 FROM json_each(changes) WHERE INSTR(LOWER(key), ?) > 0 OR LOWER(key) IN (${fieldCandidates.map(() => '?').join(',')})))`);
        subParams.push(lowerField, ...fieldCandidates);
      } else {
        subConds.push('(json_valid(changes) AND EXISTS (SELECT 1 FROM json_each(changes) WHERE INSTR(LOWER(key), ?) > 0))');
        subParams.push(lowerField);
      }
      conditions.push(`(${subConds.join(' OR ')})`);
      params.push(...subParams);
    }
    conditions.push('audit_visible(company_id, model, res_id, changes, ?, company_ids, shared) = 1');
    params.push(selected === null ? null : JSON.stringify(selected));

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const sqlQuery = `SELECT id, at, actor, model, res_id, action, changes, company_id, audited, company_ids FROM audit_log ${whereClause} ORDER BY id DESC LIMIT ?`;
    params.push(limit);
    const rows = sql.prepare(sqlQuery).all(...params);
    return send(res, 200, rows.map((r) => {
      const parsed = JSON.parse(r.changes);
      const changes = filterCompanies ? scopeAuditChanges(r.model, parsed, filterCompanies) : parsed;
      let company_ids;
      if (r.company_ids) {
        try { company_ids = JSON.parse(r.company_ids); } catch { /* ignore */ }
      }
      return {
        id: r.id, at: r.at, actor: r.actor, model: r.model, res_id: r.res_id, action: r.action, changes, company_id: r.company_id,
        ...(r.audited === 1 ? { audited: true } : {}),
        ...(Array.isArray(company_ids) && company_ids.length ? { company_ids } : {}),
      };
    }));
  }
  // Journal-posting actions (POS sales, payslips) run on the server with system rights; see posting.js.
  if (['/api/button', '/api/pos/pay', '/api/pos/close', '/api/pos/refund'].includes(path) && req.method === 'POST') {
    try {
      const body = await readJson(req);
      const snapshot = scopeFor(user);
      const out = runPosting(snapshot, allowedFor(user), path, body.request_key == null ? body : { ...body, request_key: `${user.id}:${body.request_key}` });
      const diff = diffDb(snapshot, out.db);
      commitDb(applyDiff(db, diff, writeOptions(user, null)), { actor: user.login });
      return send(res, 200, out.body);
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if (path === '/api/diff' && req.method === 'POST') {
    const body = await readJson(req);
    let remapped;
    // A browser that last synced before a restore would otherwise replay its queued edits onto the restored data.
    const seen = req.headers['x-mizan-epoch'];
    const browser = req.headers['sec-fetch-site'] !== undefined || req.headers.origin !== undefined || /^Mozilla\//.test(req.headers['user-agent'] ?? '');
    if ((browser || seen !== undefined) && seen !== String(epoch)) return send(res, 409, { error: 'The data was restored by an administrator; your unsaved edits were discarded', db: visibleDb(user) }, stamp());
    try {
      const assigned = assignIds(db, body);
      remapped = assigned.remapped;
      const diff = assigned.diff;
      // The company switcher is per user: store it with the user, never in the shared settings. It is checked first
      // but only stored once the rest of the change has been accepted, so a rejected request changes nothing.
      let selection = null;
      if (diff?.settings && typeof diff.settings === 'object') {
        const { current_company_id: current, allowed_company_ids: chosen, ...rest } = diff.settings;
        const mine = selectionFor(user);
        if ((current !== undefined && current !== mine.current_company_id) || (chosen !== undefined && JSON.stringify(chosen) !== JSON.stringify(mine.allowed_company_ids))) {
          selection = checkSelection(user, { current_company_id: current ?? mine.current_company_id, allowed_company_ids: chosen ?? mine.allowed_company_ids });
        }
        diff.settings = rest;
      }
      commitDb(applyDiff(db, diff, writeOptions(user, allowedFor(user, diff))), { actor: user.login });
      if (selection) saveSelection(user, selection);
    } catch (e) {
      return send(res, e.conflict ? 409 : 400, { error: e.message, db: visibleDb(user) }, stamp());
    }
    return send(res, 200, Object.keys(remapped).length ? { ...visibleDb(user), remapped } : visibleDb(user), stamp());
  }
  const op = /^\/api\/op\/([\w.]+)$/.exec(path);
  if (op && req.method === 'POST') {
    const body = await readJson(req).catch(() => null);
    if (!body || typeof body !== 'object') return send(res, 400, { error: 'Send a JSON object' });
    try {
      const snapshot = scopeFor(user);
      const out = runOperation(snapshot, op[1], body.request_key == null ? body : { ...body, request_key: `${user.id}:${body.request_key}` }, { allowed: allowedFor(user), direct: menuModelsFor(user) });
      commitDb(applyDiff(db, diffDb(snapshot, out.db), writeOptions(user, out.allowed)), { actor: user.login });
      return send(res, 200, out.reply);
    } catch (e) {
      return send(res, e.status ?? 400, { error: e.message });
    }
  }
  if (path === '/api/restore' && req.method === 'POST') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    try {
      const body = await readJson(req, MAX_BACKUP);
      const restored = migrate(checkBackup(body?.backup));
      // The company switcher belongs to each user, not to the shared backup being restored.
      for (const key of ['current_company_id', 'allowed_company_ids']) {
        if (key in db.settings) restored.settings[key] = db.settings[key];
        else delete restored.settings[key];
      }
      const summary = backupSummary(db, restored);
      // A dry run only reports what would change; the real restore needs the typed confirmation.
      if (body.confirm !== 'RESTORE') return send(res, 200, { dryRun: true, ...summary });
      commitDb(restored, { full: true, actor: user.login, action: 'restore' });
      console.info(`Backup restored by ${user.login}: ${summary.restored} records (was ${summary.current})`);
      return send(res, 200, { ok: true, ...summary });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  // The full business database as JSON (not the caller's filtered copy): an export for reading and re-importing records, not a restore point (see README).
  if (path === '/api/backup' && req.method === 'GET') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    return send(res, 200, blobs.inline(db), { 'Content-Disposition': `attachment; filename="mizan-backup-${new Date().toISOString().slice(0, 10)}.json"` });
  }
  if (path === '/api/currency-rates/update' && req.method === 'POST') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    try {
      const body = await readJson(req);
      const companyId = body?.company_id ?? body?.companyId;
      if (!companyId) return send(res, 400, { error: 'company_id is required' });
      const { updateCompanyCurrencyRates } = await import('./currencyRates.js');
      const store = storeFor(writeOptions(user), user.login);
      const { db: updatedDb, date } = await updateCompanyCurrencyRates(store.get(), companyId);
      store.commit(updatedDb);
      return send(res, 200, { ok: true, date });
    } catch (e) {
      return send(res, 400, { error: e.message });
    }
  }
  if (path === '/api/reset' && req.method === 'POST') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    if (!RESET_ALLOWED) return send(res, 403, { error: 'Reset is disabled on this server (set MIZAN_ALLOW_RESET=1 to allow it)' });
    if ((await readJson(req)).confirm !== 'RESET') return send(res, 400, { error: 'Type RESET to confirm' });
    // Keep what is about to be wiped, next to the database file: owner-only, never over an existing file. The copy and
    // the reset happen in one synchronous step, so no other request can commit in between and be lost.
    const saved = `${DB_PATH}.before-reset-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(saved, JSON.stringify(db), { flag: 'wx', mode: 0o600 });
    console.info(`Data reset to the demo database by ${user.login}; previous data saved to ${saved}`);
    commitDb(seed(), { full: true, actor: user.login, action: 'reset' });
    return send(res, 200, db, { 'X-Mizan-Epoch': String(epoch) });
  }
  if (path === '/api/keys') {
    if (req.method === 'GET') return send(res, 200, sql.prepare('SELECT name, created FROM api_keys WHERE user_id = ? ORDER BY created').all(user.id));
    if (req.method === 'POST') {
      const { name } = await readJson(req);
      const key = `mzn_${randomBytes(24).toString('base64url')}`;
      const label = String(name || 'API key').slice(0, 60);
      const created = Date.now();
      withAudit(user.login, 'auth.api_key', user.id, 'create', { name: [null, label], created: [null, created] },
        () => writeSql('INSERT INTO api_keys (key_hash, user_id, name, created) VALUES (?, ?, ?, ?)', sha256(key), user.id, label, created));
      return send(res, 201, { key }); // shown once; only the hash is stored
    }
    if (req.method === 'DELETE') {
      const created = Number(new URL(req.url, 'http://x').searchParams.get('created'));
      withAudit(user.login, 'auth.api_key', user.id, 'delete', { created: [created, null] },
        () => writeSql('DELETE FROM api_keys WHERE user_id = ? AND created = ?', user.id, created));
      return send(res, 200, { ok: true });
    }
  }
  if (path === '/api/users') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    if (req.method === 'GET') return send(res, 200, sql.prepare('SELECT id, login, name, is_admin AS isAdmin, apps, companies FROM users ORDER BY id').all());
    if (req.method === 'POST') {
      try {
        createUser(await readJson(req), user.login);
      } catch (e) {
        return send(res, 400, { error: /UNIQUE/.test(e.message) ? 'Login already exists' : e.message });
      }
      return send(res, 201, { ok: true });
    }
  }
  if (path === '/api/users/revoke' && req.method === 'POST') {
    if (!user.isAdmin) return send(res, 403, { error: 'Admins only' });
    const { id, password } = await readJson(req);
    const target = sql.prepare('SELECT id FROM users WHERE id = ?').get(Number(id));
    if (!target) return send(res, 404, { error: 'User not found' });
    if (password) { try { validatePassword(password); } catch (e) { return send(res, 400, { error: e.message }); } }
    const creds = password ? hashPassword(password) : null;
    // Password, sessions and API keys change together: a revoked user never keeps a usable key.
    withAudit(user.login, 'auth.user', target.id, 'revoke_access', { sessions: ['all', null], api_keys: ['all', null], ...(creds && { password: ['***', '***'] }) }, () => {
      if (creds) writeSql('UPDATE users SET salt = ?, hash = ? WHERE id = ?', creds.salt, creds.hash, target.id);
      writeSql('DELETE FROM sessions WHERE user_id = ?', target.id);
      writeSql('DELETE FROM api_keys WHERE user_id = ?', target.id);
    });
    return send(res, 200, { ok: true });
  }
  return send(res, 404, { error: 'Not found' });
}

async function website(req, res, path) {
  const url = new URL(req.url, 'http://x');
  const user = sessionUser(req);
  const back = url.searchParams.get('return');
  if (req.method === 'GET' && path === '/' && user && /^\/(?!\/)/.test(back ?? '') && !/[\u0000-\u0020\u007f\\]/.test(back)) {
    res.writeHead(302, { Location: back, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'GET' && ['/sitemap.xml', '/robots.txt'].includes(path)) {
    const xml = path === '/sitemap.xml';
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': `${xml ? 'application/xml' : 'text/plain'}; charset=utf-8`, 'Cache-Control': 'public, max-age=300' });
    return res.end((xml ? sitemap : robots)(db, websiteOrigin()));
  }
  if (req.method === 'GET' && path.startsWith('/share/')) {
    const key = `share:${clientIp(req)}`;
    if (tooMany(key)) return send(res, 429, { error: 'Too many requests' });
    const out = sharePage(db, path, new Date().toISOString().slice(0, 10), blobs.get);
    if (out) {
      if (out.status === 404) recordFailure(key);
      res.writeHead(out.status, { ...SECURITY_HEADERS, ...out.headers });
      return res.end(out.body);
    }
  }
  if (!['GET', 'POST'].includes(req.method) || path.startsWith('/assets/') || extname(path)) return serveStatic(req, res);
  let decoded;
  try { decoded = decodeURIComponent(path); } catch { return send(res, 400, { error: 'Invalid URL' }); }
  const access = resolveUrl(db, decoded);
  const page = search(db, 'website.page').find((p) => p.slug.replace(/^\/+|\/+$/g, '') === decoded.replace(/^\/+|\/+$/g, ''));
  if (access?.redirect && req.method === 'GET') {
    res.writeHead(access.redirect.status, { Location: access.redirect.to, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (access?.needsPassword && !pageUnlocked(req, page)) {
    let status = 200;
    if (req.method === 'POST') {
      const key = `pagepassword:${clientIp(req)}`;
      if (tooMany(key)) return send(res, 429, { error: 'Too many attempts, try again later' });
      recordFailure(key);
      if (req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: 'Cross-site request refused' });
      if (!String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) return send(res, 415, { error: 'Submit the password form' });
      let raw;
      try { raw = await readRaw(req, 4096); } catch { return send(res, 413, { error: 'Request too large' }); }
      if (checkPagePassword(page, new URLSearchParams(raw.toString('utf8')).get('password'))) {
        res.writeHead(303, { Location: path, 'Cache-Control': 'no-store', 'Set-Cookie': `${pageCookie(page)}=${pageToken(page)}; HttpOnly; SameSite=Lax; Path=${/^[\w\-./%~]*$/.test(path) ? path : '/'}; Max-Age=1209600${SECURE ? '; Secure' : ''}` });
        return res.end();
      }
      status = 403;
    }
    const action = path.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Page password</title></head><body><main><h1>Page password</h1>${status === 403 ? '<p role="alert">Wrong password</p>' : ''}<form method="post" action="${action}"><label>Password <input type="password" name="password" autocomplete="current-password" required maxlength="4000"></label><button type="submit">Continue</button></form></main></body></html>`);
  }
  if (access?.needsLogin && !user) {
    res.writeHead(302, { Location: `/?return=${encodeURIComponent(path + url.search)}#/`, 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (req.method === 'POST') return send(res, 405, { error: 'Method not allowed' });
  if (url.searchParams.has('website_data')) return send(res, access ? 200 : 404, siteOf(req));
  const builtIn = path === '/' || /^\/(shop|blog|forum)(\/|$)/.test(path);
  const hash = user ? '#/website/site' : /^\/(shop|blog|forum)(\/|$)/.test(path) ? `#/shop/${path.replace(/^\/(shop\/?)?/, '')}` : `#/shop/page/${encodeURIComponent(decoded.replace(/^\/+|\/+$/g, ''))}`;
  return serveStatic(req, res, access || builtIn ? 200 : 404, path === '/' ? undefined : hash);
}

const portal = createPortal({ sql, getDb: () => db, commitDb, sessionUser, allowedFor: menuModelsFor, canSee: (u, model, rec) => visibleTo(companiesFor(u), model, rec, db), canWrite: (u, model) => (allowedFor(u)?.has(model) ?? true) && !readOnlyFor(u)?.has(model), clientIp, tooMany, recordFailure, readRaw, securityHeaders: SECURITY_HEADERS, log });
const signing = createSigning({ getDb: () => db, commitDb, clientIp, tooMany, recordFailure, readRaw, securityHeaders: SECURITY_HEADERS });

const LOG_REQUESTS = process.env.MIZAN_LOG_REQUESTS !== '0';

const server = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  res.acceptsGzip = /\bgzip\b/.test(req.headers['accept-encoding'] ?? '');
  const requestId = randomUUID();
  const started = process.hrtime.bigint();
  res.setHeader('X-Request-Id', requestId);
  if (LOG_REQUESTS) {
    res.on('close', () => log('info', 'request', {
      requestId, method: req.method, path: redactPath(path), status: res.statusCode, ms: Number((process.hrtime.bigint() - started) / 1000000n),
    }));
  }
  try {
    if (await portal.handle(req, res)) return;
    if (await signing(req, res)) return;
    if (path.startsWith('/api/')) await api(req, res, path);
    else await website(req, res, path);
  } catch (e) {
    log('error', 'request failed', { requestId, method: req.method, path: redactPath(path), error: e });
    if (!res.headersSent) send(res, 500, { error: 'Server error', requestId });
  }
});

const WHATWG_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540,
  548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049,
  3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

const listen = () => {
  server.listen(PORT, () => {
    const port = server.address().port;
    if (PORT === 0 && WHATWG_BLOCKED_PORTS.has(port)) {
      server.close(() => listen());
      return;
    }
    const url = `http://localhost:${port}`;
    console.info(`Mizan listening on ${url}`);
    if (process.send) process.send({ type: 'ready', port, url });
    setImmediate(runJobs);
  });
};
listen();

// Scheduled actions (recurring invoices, accruals): at start, then hourly; saved only when something changed.
const JOB_INTERVAL_MS = 60 * 60 * 1000;
let jobsRunning = false;
const runJobs = async () => {
  if (jobsRunning) return;
  jobsRunning = true;
  try {
    let base = db;
    const commitFollowUps = (_before, after) => {
      commitDb(applyDiff(db, diffDb(base, after), { author: 'Scheduler', isAdmin: true }), { actor: 'scheduler' });
      base = db;
      return db;
    };
    const next = await runScheduledJobs(base, undefined, { onError: (job, error) => log('error', 'scheduled job failed', { job, error }), deliverFollowUp: createMailTransport({ smtp: SMTP, getDb: () => db }), commitFollowUps });
    if (next !== base) commitDb(applyDiff(db, diffDb(base, next), { author: 'Scheduler', isAdmin: true }), { actor: 'scheduler' });
    if (integrationStatus(ENV).sms) {
      const store = storeFor({ author: 'Scheduler', isAdmin: true }, 'scheduler');
      const pending = search(db, 'sms.campaign').filter((campaign) => campaign.followup_sms && search(db, 'sms.trace').some((trace) => trace.campaign_id === campaign.id && trace.state === 'outgoing'));
      for (const campaign of pending) await sendSmsCampaign(ENV, store, { id: campaign.id });
    }
    // Documents still open at Flick: refresh their status, and finish sends whose answer was lost (same Idempotency-Key).
    if (integrationStatus(ENV).flick) {
      await pollFlickDocuments(ENV, storeFor({ author: 'Scheduler', isAdmin: true }, 'scheduler'), { onError: (id, error) => log('error', 'Flick status refresh failed', { id, error }) });
    }
  } catch (e) {
    log('error', 'scheduled job failed', { error: e });
  } finally {
    jobsRunning = false;
  }
};
// The first run waits until the server is listening, so a restart answers requests before the jobs finish.
setInterval(runJobs, JOB_INTERVAL_MS).unref();
scheduleSnapshots(DB_PATH);

// Scheduled mailings and A/B test winners go out by email (only when SMTP is configured).
const MAIL_JOB_INTERVAL_MS = 10 * 60 * 1000;
// Links in scheduled emails need the configured public address; without MIZAN_PUBLIC_URL they wait for configuration.
const runMailJobs = async () => {
  const mailBase = configuredBase();
  if (!SMTP || !mailBase) return;
  const at = new Date().toISOString().slice(0, 10);
  const jobs = [
    (store) => resumeQueued(SMTP, store, mailBase),
    ...dueMailings(db, at).map((m) => (store) => deliverMailing(SMTP, store, m.id, mailBase)),
    ...dueAbWinners(db, at).map((key) => (store) => {
      const winner = selectWinner(store.get(), key);
      return winner ? deliver(SMTP, store, (x, opts) => sendWinner(x, winner.id, opts), mailBase) : null;
    }),
  ];
  for (const job of jobs) {
    try {
      await job(storeFor({ author: 'Scheduler', isAdmin: true }));
    } catch (e) {
      log('error', 'scheduled mailing failed', { error: e });
    }
  }
};
// A validated delivery is confirmed to its customer right after it is saved; what a restart left over goes out at start.
let deliveryMailsRunning = false;
async function runDeliveryMails() {
  if (deliveryMailsRunning) return;
  deliveryMailsRunning = true;
  try {
    const onError = (error) => log('error', 'delivery confirmation email failed', { error });
    do { await sendDeliveryMails(SMTP, storeFor({ author: 'Scheduler', isAdmin: true }), { onError }); } while (hasDeliveryMails(db));
  } catch (e) {
    log('error', 'delivery confirmation emails failed', { error: e });
  } finally {
    deliveryMailsRunning = false;
  }
}
setImmediate(runDeliveryMails);
// A signed or confirmed sales order is noted and confirmed to its customer right after it is saved.
async function runSaleMails(events) {
  try {
    const onError = (error) => log('error', 'sales confirmation email failed', { error });
    await sendSaleMails(SMTP, storeFor({ author: 'Scheduler', isAdmin: true }), events, { portalUrl: orderPortalUrl(), onError });
  } catch (e) {
    log('error', 'sales confirmation emails failed', { error: e });
  }
}
// The same for the confirmation text message (Inventory's Text Confirmation), through the SMS gateway.
let deliverySmsRunning = false;
async function runDeliverySms() {
  if (deliverySmsRunning) return;
  deliverySmsRunning = true;
  try {
    const onError = (error) => log('error', 'delivery confirmation SMS failed', { error });
    do { await sendDeliverySms(ENV, storeFor({ author: 'Scheduler', isAdmin: true }), { onError }); } while (hasDeliverySms(db));
  } catch (e) {
    log('error', 'delivery confirmation SMS failed', { error: e });
  } finally {
    deliverySmsRunning = false;
  }
}
setImmediate(runDeliverySms);
runMailJobs();
setInterval(runMailJobs, MAIL_JOB_INTERVAL_MS).unref();

// Scheduled currency rate updates fetch daily rates for companies with automatic intervals.
const CURRENCY_RATES_JOB_INTERVAL_MS = 60 * 60 * 1000;
let currencyRatesJobRunning = false;
const runCurrencyRatesJob = async () => {
  if (currencyRatesJobRunning) return;
  currencyRatesJobRunning = true;
  try {
    const { updateDueCurrencyRates } = await import('./currencyRates.js');
    await updateDueCurrencyRates(storeFor({ author: 'Scheduler', isAdmin: true }), { log });
  } catch (e) {
    log('error', 'scheduled currency rates update failed', { error: e });
  } finally {
    currencyRatesJobRunning = false;
  }
};
runCurrencyRatesJob();
setInterval(runCurrencyRatesJob, CURRENCY_RATES_JOB_INTERVAL_MS).unref();

sql.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
