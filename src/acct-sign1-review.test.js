import test from 'node:test';
import assert from 'node:assert/strict';
import { seed } from './seed.js';
import { duplicateValues } from './duplicate.js';
import { create, read, write } from './orm.js';
import { postAutoPostMoves, postMove, resetMove } from './models/accounting.js';
import { runScheduledJobs } from './models/scheduler.js';
import { createLockException, lockActorLogin } from './models/lockexception.js';
import { addDays, shiftMonth, today } from './models/common.js';
import { diffDb, applyDiff } from './sync.js';
import { createCompany, restrictRecords } from './models/company.js';
import { setActor } from './models/actor.js';
import { redactForApps } from './models/index.js';
import { referencesBlob } from '../server/blobs.js';
import { invoicePdfFingerprint, invoiceSignaturePosition } from '../server/invoicePdf.js';
import { printableInvoiceSigner } from './models/invoicePrint.js';

const setStoredSignature = (db, employeeId, values) => ({ ...db, records: { ...db.records, 'hr.employee': db.records['hr.employee'].map((r) => r.id === employeeId ? { ...r, ...values } : r) } });
const blob = { name: 'signature.png', type: 'image/png', size: 5, blob: 'a'.repeat(32) };

test('employee duplication does not copy a signature', () => {
  let db = seed(); db = setStoredSignature(db, 2, { sign_signature: blob });
  const copy = duplicateValues('hr.employee', read(db, 'hr.employee', 2), db);
  assert.equal(copy.sign_signature, undefined);
});

test('PDF fingerprint ignores non-rendered signatures and reflects a visible signature', () => {
  let db = seed(); db = setStoredSignature(db, 2, { sign_signature: blob });
  const move = db.records['account.move'].find((r) => r.move_type === 'out_invoice');
  const staged = (data, updates) => ({ ...data, records: { ...data.records, 'account.move': data.records['account.move'].map((r) => r.id === move.id ? { ...r, ...updates } : r) } });
  db = staged(db, { state: 'draft', signing_user: 2 });
  const before = invoicePdfFingerprint(db, move.id);
  db = write(db, 'hr.employee', 2, { name: 'New Name' });
  assert.equal(invoicePdfFingerprint(db, move.id), before);
  db = write(db, 'res.company', move.company_id ?? 1, { sign_invoice: true });
  assert.equal(invoicePdfFingerprint(db, move.id), before);
  db = staged(db, { state: 'posted', signing_user_name: 'Frozen Name', signing_signature: blob });
  const visible = invoicePdfFingerprint(db, move.id);
  db = write(db, 'hr.employee', 2, { name: 'Another Name' });
  assert.equal(invoicePdfFingerprint(db, move.id), visible);
  db = staged(db, { signing_user_name: 'New Frozen Name' });
  assert.notEqual(invoicePdfFingerprint(db, move.id), visible);
});


test('signature visibility requires a posted non-proforma customer document', () => {
  let db = seed(); db = setStoredSignature(db, 2, { sign_signature: blob });
  const company = { sign_invoice: true };
  const move = { state: 'posted', move_type: 'out_invoice', signing_user: 2, signing_user_name: 'Signer', signing_signature: blob };
  assert.ok(printableInvoiceSigner(db, move, company));
  assert.equal(printableInvoiceSigner(db, { ...move, state: 'draft' }, company), null);
  assert.equal(printableInvoiceSigner(db, move, company, { proforma: true }), null);
  assert.equal(printableInvoiceSigner(db, { ...move, move_type: 'in_invoice' }, company), null);
});

test('Arabic signature image and text anchor stay inside the page', () => {
  const rtl = invoiceSignaturePosition(true);
  assert.equal(rtl.align, 'right');
  assert.ok(rtl.imageX >= 40 && rtl.imageX + 150 <= 555.28);
  assert.ok(rtl.textX >= rtl.imageX && rtl.textX <= 555.28);
  const ltr = invoiceSignaturePosition(false);
  assert.equal(ltr.align, 'left'); assert.equal(ltr.textX, ltr.imageX);
});


test('draft signer is system managed and reset clears it locally and through sync', () => {
  const initial = seed();
  const made = create(initial, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  assert.throws(() => write(made.db, 'account.move', made.id, { signing_user: 2 }), /Signing User/);
  const forged = { ...made.db, records: { ...made.db.records, 'account.move': made.db.records['account.move'].map((r) => r.id === made.id ? { ...r, signing_user: 2 } : r) } };
  assert.throws(() => applyDiff(made.db, diffDb(made.db, forged), { isAdmin: true }), /Signing User/);
  const posted = postMove(made.db, made.id);
  const reset = resetMove(posted, made.id).db;
  assert.equal(read(reset, 'account.move', made.id).signing_user, null);
  assert.equal(read(applyDiff(posted, diffDb(posted, reset), { isAdmin: true }), 'account.move', made.id).signing_user, null);
});


test('recurring customer invoice does not carry the prior signer to its draft', () => {
  const made = create(seed(), 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, auto_post: 'monthly', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  const posted = postMove(made.db, made.id);
  const next = posted.records['account.move'].find((move) => move.auto_post_origin_id === made.id);
  assert.ok(next); assert.equal(next.state, 'draft'); assert.equal(next.signing_user ?? null, null);
});


test('posting sync ignores an employee hidden by company scope', () => {
  let full = seed(); const branch = createCompany(full, { name: 'Branch' }); full = branch.db;
  full = write(full, 'hr.employee', 2, { user_login: 'poster', company_id: branch.id });
  const made = create(full, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: null, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  full = made.db;
  const scoped = { ...full, records: restrictRecords(full, new Set([1])).records };
  setActor({ login: 'poster' });
  try {
    const posted = postMove(scoped, made.id);
    assert.equal(read(posted, 'account.move', made.id).signing_user, null);
    const synced = applyDiff(full, diffDb(scoped, posted), { isAdmin: true, login: 'poster', companies: new Set([1]) });
    assert.equal(read(synced, 'account.move', made.id).signing_user ?? null, null);
  } finally { setActor(null); }
});


test('a clerk cannot choose a different employee as signer, while a manager may', () => {
  let db = seed(); db = write(db, 'hr.employee', 1, { user_login: 'clerk' });
  const made = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  setActor({ login: 'clerk', isAdmin: false });
  try {
    const posted = postMove(made.db, made.id);
    assert.equal(read(posted, 'account.move', made.id).signing_user, 1);
    assert.equal(read(applyDiff(made.db, diffDb(made.db, posted), { isAdmin: false, login: 'clerk' }), 'account.move', made.id).signing_user, 1);
    const forged = { ...posted, records: { ...posted.records, 'account.move': posted.records['account.move'].map((r) => r.id === made.id ? { ...r, signing_user: 2 } : r) } };
    assert.throws(() => applyDiff(made.db, diffDb(made.db, forged), { isAdmin: false, login: 'clerk' }), /Signing User/);
    assert.throws(() => write(made.db, 'account.move', made.id, { state: 'posted', signing_user: 2, signing_user_name: read(db, 'hr.employee', 2).name }, { internal: true, login: 'clerk' }), /Signing User/);
    setActor({ login: 'clerk', isAdmin: true });
    const managerPost = postMove(made.db, made.id);
    assert.equal(read(managerPost, 'account.move', made.id).signing_user, 2);
    assert.equal(read(applyDiff(made.db, diffDb(made.db, managerPost), { isAdmin: true, login: 'clerk' }), 'account.move', made.id).signing_user, 2);
  } finally { setActor(null); }
});


test('posted signature and name are frozen, guarded, and cleared on reset', () => {
  let db = seed(); db = setStoredSignature(db, 2, { sign_signature: blob });
  const made = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  const posted = postMove(made.db, made.id, { login: 'manager', isAdmin: true });
  const move = read(posted, 'account.move', made.id);
  assert.equal(move.signing_user_name, read(db, 'hr.employee', 2).name);
  assert.deepEqual(move.signing_signature, blob);
  assert.notStrictEqual(move.signing_signature, read(db, 'hr.employee', 2).sign_signature);
  const synced = applyDiff(made.db, diffDb(made.db, posted), { isAdmin: true, login: 'manager' });
  assert.deepEqual(read(synced, 'account.move', made.id).signing_signature, blob);
  const changedProfile = write(posted, 'hr.employee', 2, { name: 'Renamed', sign_signature: null });
  assert.deepEqual(printableInvoiceSigner(changedProfile, read(changedProfile, 'account.move', made.id), { sign_invoice: true }), { name: move.signing_user_name, sign_signature: blob });
  const repostDraft = resetMove(changedProfile, made.id).db;
  const repost = postMove(repostDraft, made.id, { login: 'manager', isAdmin: true });
  assert.equal(read(repost, 'account.move', made.id).signing_user_name, 'Renamed');
  assert.equal(read(repost, 'account.move', made.id).signing_signature, null);
  assert.throws(() => write(posted, 'account.move', made.id, { signing_user_name: 'Forged' }), /Signing User/);
  const fake = { ...posted, records: { ...posted.records, 'account.move': posted.records['account.move'].map((r) => r.id === made.id ? { ...r, signing_user_name: 'Forged' } : r) } };
  assert.throws(() => applyDiff(made.db, diffDb(made.db, fake), { isAdmin: true, login: 'manager' }), /Signing User/);
  const reset = resetMove(posted, made.id).db;
  assert.equal(read(reset, 'account.move', made.id).signing_user_name, null);
  assert.equal(read(reset, 'account.move', made.id).signing_signature, null);
});


test('employee signature is private to its owner and HR, including blob discovery', () => {
  let db = seed(); db = setStoredSignature(db, 2, { sign_signature: blob, user_login: 'owner' });
  const other = redactForApps(db, ['accounting'], 'other');
  assert.equal(read(other, 'hr.employee', 2).sign_signature, undefined);
  assert.equal(referencesBlob(other, blob.blob), false);
  const posted = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m, i) => i ? m : { ...m, state: 'posted', move_type: 'out_invoice', signing_signature: blob }) } };
  assert.equal(referencesBlob(redactForApps(posted, ['accounting'], 'other'), blob.blob), false);
  const enabled = write(posted, 'res.company', 1, { sign_invoice: true });
  assert.equal(referencesBlob(redactForApps(enabled, ['accounting'], 'other'), blob.blob), true);
  assert.deepEqual(read(redactForApps(db, ['accounting'], 'owner'), 'hr.employee', 2).sign_signature, blob);
  assert.deepEqual(read(redactForApps(db, ['employees'], 'other'), 'hr.employee', 2).sign_signature, blob);
});


test('employee signatures reject non-images both locally and on sync', () => {
  const db = seed();
  const file = { name: 'bad.png', type: 'image/png', size: 4, data: 'data:image/png;base64,YmFkIQ==' };
  assert.throws(() => write(db, 'hr.employee', 2, { sign_signature: file }), /Signature must be a PNG or JPEG image/);
  const forged = { ...db, records: { ...db.records, 'hr.employee': db.records['hr.employee'].map((r) => r.id === 2 ? { ...r, sign_signature: file } : r) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { isAdmin: true }), /Signature must be a PNG or JPEG image/);
  const large = { name: 'large.png', type: 'image/png', size: 512 * 1024 + 1, data: `data:image/png;base64,${Buffer.alloc(512 * 1024 + 1).toString('base64')}` };
  assert.throws(() => write(db, 'hr.employee', 2, { sign_signature: large }), /Signature must be a PNG or JPEG image/);
  const stagedLarge = { ...db, records: { ...db.records, 'hr.employee': db.records['hr.employee'].map((r) => r.id === 2 ? { ...r, sign_signature: large } : r) } };
  assert.throws(() => applyDiff(db, diffDb(db, stagedLarge), { isAdmin: true }), /Signature must be a PNG or JPEG image/);
});


test('a manager cannot sign with a salesperson from another invoice company', () => {
  let db = seed(); const branch = createCompany(db, { name: 'Other' }); db = branch.db;
  db = write(db, 'hr.employee', 1, { user_login: 'manager' });
  db = write(db, 'hr.employee', 2, { company_id: branch.id });
  const made = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  setActor({ login: 'manager', isAdmin: true });
  try {
    const posted = postMove(made.db, made.id);
    assert.equal(read(posted, 'account.move', made.id).signing_user, 1);
    assert.equal(read(applyDiff(made.db, diffDb(made.db, posted), { isAdmin: true, login: 'manager', companies: new Set([1, branch.id]) }), 'account.move', made.id).signing_user, 1);
  } finally { setActor(null); }
});


test('a redacted client can reset a signed invoice while the setting is off', () => {
  let db = setStoredSignature(seed(), 2, { sign_signature: blob });
  const made = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  db = postMove(made.db, made.id, { login: 'manager', isAdmin: true });
  const client = redactForApps(db, ['accounting'], 'other');
  assert.equal(read(client, 'account.move', made.id).signing_signature, undefined);
  const reset = resetMove(client, made.id).db;
  const synced = applyDiff(db, diffDb(client, reset), { isAdmin: false, login: 'other' });
  assert.equal(read(synced, 'account.move', made.id).signing_signature, null);
});


test('scheduled invoices remain unsigned even with an assigned salesperson and a live actor', () => {
  let db = setStoredSignature(seed(), 2, { sign_signature: blob, user_login: 'salesperson' });
  db = write(db, 'hr.employee', 1, { user_login: 'clerk' });
  db = write(db, 'res.company', 1, { sign_invoice: true });
  const made = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_date: '2026-01-01', auto_post: 'at_date', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  setActor({ login: 'clerk', isAdmin: false });
  try {
    for (const posted of [postAutoPostMoves(made.db, '2026-01-01'), runScheduledJobs(made.db, '2026-01-01')]) {
      const move = read(posted, 'account.move', made.id);
      assert.equal(move.state, 'posted');
      assert.equal(move.signing_user ?? null, null);
      assert.equal(move.signing_user_name ?? null, null);
      assert.equal(move.signing_signature ?? null, null);
      const synced = applyDiff(made.db, diffDb(made.db, posted), { author: 'Scheduler', isAdmin: true });
      assert.equal(read(synced, 'account.move', made.id).signing_user ?? null, null);
      assert.equal(read(synced, 'account.move', made.id).signing_signature ?? null, null);
      const forged = { ...posted, records: { ...posted.records, 'account.move': posted.records['account.move'].map((r) => r.id === made.id ? { ...r, signing_user: 2, signing_user_name: read(db, 'hr.employee', 2).name, signing_signature: blob } : r) } };
      assert.throws(() => applyDiff(made.db, diffDb(made.db, forged), { author: 'Scheduler', isAdmin: true, internal: true }), /Signing User/);
    }
    const forced = postMove(made.db, made.id, { autoPost: true, anonymous: true, login: 'salesperson', isAdmin: true });
    assert.equal(read(forced, 'account.move', made.id).signing_user, null);
    const manualOverride = postMove(made.db, made.id, { autoPost: true, login: 'salesperson', isAdmin: false });
    assert.equal(read(manualOverride, 'account.move', made.id).signing_user, 2);
    assert.equal(read(applyDiff(made.db, diffDb(made.db, manualOverride), { login: 'salesperson', isAdmin: false }), 'account.move', made.id).signing_user, 2);
    for (const context of [{ login: 'salesperson', isAdmin: false }, { login: 'manager', isAdmin: true }]) {
      const manual = postMove(made.db, made.id, context);
      assert.equal(read(manual, 'account.move', made.id).signing_user, 2);
      assert.deepEqual(read(manual, 'account.move', made.id).signing_signature, blob);
      assert.equal(read(applyDiff(made.db, diffDb(made.db, manual), context), 'account.move', made.id).signing_user, 2);
    }
    setActor(null);
    const unattended = postAutoPostMoves(made.db, '2026-01-01');
    assert.equal(read(unattended, 'account.move', made.id).signing_user, null);
    assert.equal(read(applyDiff(made.db, diffDb(made.db, unattended), { isAdmin: true }), 'account.move', made.id).signing_user ?? null, null);
  } finally { setActor(null); }
});


test('posting dates and signatures use the explicit user or anonymous scheduler, not the ambient exception', () => {
  const invoiceDate = shiftMonth(today(), -2);
  const saleLock = addDays(invoiceDate, 5);
  let db = setStoredSignature(seed(), 2, { sign_signature: blob, user_login: 'salesperson' });
  db = write(db, 'hr.employee', 1, { user_login: 'ambient' });
  db = write(db, 'res.company', 1, { sale_lock_date: saleLock });
  db = createLockException(db, { company_id: 1, user_id: 1, lock_field: 'sale', lock_date: addDays(invoiceDate, -1), end_datetime: new Date(Date.now() + 86400000).toISOString(), reason: 'Personal exception' });
  const draft = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_date: invoiceDate, auto_post: 'at_date', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
  setActor({ login: 'ambient', isAdmin: false });
  try {
    for (const context of [{ login: 'salesperson', isAdmin: false }, { login: 'manager', isAdmin: true }]) {
      const posted = postMove(draft.db, draft.id, context);
      const move = read(posted, 'account.move', draft.id);
      assert.ok(move.date > saleLock);
      assert.equal(move.invoice_date, invoiceDate);
      assert.equal(move.signing_user, 2);
      assert.deepEqual(move.signing_signature, blob);
      const synced = read(applyDiff(draft.db, diffDb(draft.db, posted), context), 'account.move', draft.id);
      assert.equal(synced.date, move.date);
      assert.equal(synced.signing_user, 2);
    }
    assert.equal(lockActorLogin({ login: null }), null);
    assert.equal(lockActorLogin({}), 'ambient');
    const ordinary = read(postMove(draft.db, draft.id), 'account.move', draft.id);
    assert.equal(ordinary.date ?? ordinary.invoice_date, invoiceDate);
    assert.equal(ordinary.signing_user, 1);
    const scheduled = postAutoPostMoves(draft.db, today());
    const scheduledMove = read(scheduled, 'account.move', draft.id);
    assert.equal(scheduledMove.state, 'posted');
    assert.ok(scheduledMove.date > saleLock);
    assert.equal(scheduledMove.signing_user, null);
    assert.equal(scheduledMove.signing_signature, null);
    const synced = read(applyDiff(draft.db, diffDb(draft.db, scheduled), { author: 'Scheduler', isAdmin: true }), 'account.move', draft.id);
    assert.equal(synced.date, scheduledMove.date);
    assert.equal(synced.signing_user ?? null, null);
  } finally { setActor(null); }
});


test('hard tax lock uses the explicit poster and an anonymous scheduler', () => {
  const invoiceDate = shiftMonth(today(), -2);
  const taxLock = addDays(invoiceDate, 5);
  let db = seed();
  db = write(db, 'hr.employee', 1, { user_login: 'ambient' });
  db = write(db, 'res.company', 1, { tax_lock_date: taxLock });
  db = createLockException(db, { company_id: 1, user_id: 1, lock_field: 'tax', lock_date: addDays(invoiceDate, -1), end_datetime: new Date(Date.now() + 86400000).toISOString(), reason: 'Personal tax exception' });
  const draft = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 1, invoice_date: invoiceDate, auto_post: 'at_date', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 14 }] });
  setActor({ login: 'ambient', isAdmin: false });
  try {
    const ambientPost = postMove(draft.db, draft.id);
    assert.equal(read(ambientPost, 'account.move', draft.id).state, 'posted');
    assert.equal(read(applyDiff(draft.db, diffDb(draft.db, ambientPost), { login: 'ambient', isAdmin: false }), 'account.move', draft.id).state, 'posted');
    assert.throws(() => postMove(draft.db, draft.id, { login: 'manager', isAdmin: true }), /locked/i);
    assert.throws(() => applyDiff(draft.db, diffDb(draft.db, ambientPost), { login: 'manager', isAdmin: true, internal: true }), /locked/i);
    const scheduled = postAutoPostMoves(draft.db, today());
    assert.equal(read(scheduled, 'account.move', draft.id).state, 'draft');
    assert.equal(read(scheduled, 'account.move', draft.id).signing_user ?? null, null);
  } finally { setActor(null); }
});
