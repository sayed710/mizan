import test from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';
import { register } from 'node:module';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { seed } from './seed.js';
import { create, read, write } from './orm.js';
import { models } from './registry.js';
import { setActor } from './models/actor.js';
import { postMove, resetMove, creditNote } from './models/accounting.js';
import { createCompany, accountInCompany } from './models/company.js';
import { diffDb, applyDiff } from './sync.js';
import { generateInvoicePdf } from '../server/invoicePdf.js';
import { validPdfImage } from '../server/pdfKit.js';

function invoice(db, company = 1) {
  const journal = db.records['account.journal'].find((j) => j.type === 'sale' && (!j.company_id || j.company_id === company));
  const account = db.records['account.account'].find((a) => ['income', 'income_other'].includes(a.account_type) && accountInCompany(a, company));
  return create(db, 'account.move', { move_type: 'out_invoice', company_id: company, partner_id: 1, journal_id: journal.id, invoice_user_id: null, invoice_line_ids: [{ name: 'Service', account_id: account.id, qty: 1, price_unit: 100, tax: 0 }] });
}
const rawMove = (db, id, vals) => ({ ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === id ? { ...m, ...vals } : m) } });
function png() {
  const chunk = (type, data) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(1, 0); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 128]))), chunk('IEND', Buffer.alloc(0))]);
}
const file = (bytes, type = 'png') => ({ name: `signature.${type}`, type: `image/${type}`, size: bytes.length, data: `data:image/${type};base64,${bytes.toString('base64')}` });

test('posting, reposting and refunds choose and freeze the employee signer through sync', () => {
  let db = seed();
  setActor({ login: 'poster', name: 'Poster', isAdmin: true });
  try { db = write(db, 'hr.employee', 1, { user_login: 'poster' });
    let inv = invoice(db); db = write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 });
    const before = db; const posted = postMove(db, inv.id);
    assert.equal(read(posted, 'account.move', inv.id).signing_user, 2);
    const synced = applyDiff(before, diffDb(before, posted), { isAdmin: true, login: 'poster' });
    assert.equal(read(synced, 'account.move', inv.id).signing_user, 2);
    assert.throws(() => write(posted, 'account.move', inv.id, { signing_user: 1 }), /Signing User/);
    assert.throws(() => write(posted, 'account.move', inv.id, { signing_user: 1 }, { internal: true, login: 'poster' }), /Signing User/);
    assert.throws(() => applyDiff(posted, diffDb(posted, rawMove(posted, inv.id, { signing_user: 1 })), { isAdmin: true, login: 'poster' }), /Signing User/);
    assert.throws(() => applyDiff(before, diffDb(before, rawMove(posted, inv.id, { signing_user: 1 })), { isAdmin: true, login: 'poster' }), /Signing User/);
    db = resetMove(posted, inv.id).db; db = write(db, 'account.move', inv.id, { invoice_user_id: 3 }); const repostDraft = db; db = postMove(db, inv.id);
    assert.equal(read(applyDiff(repostDraft, diffDb(repostDraft, db), { isAdmin: true, login: 'poster' }), 'account.move', inv.id).signing_user, 3);
    assert.equal(read(db, 'account.move', inv.id).signing_user, 3);
    const refund = creditNote(db, read(db, 'account.move', inv.id));
    db = postMove(refund.db, refund.id); assert.equal(read(db, 'account.move', refund.id).signing_user, 1);
    assert.equal(read(applyDiff(refund.db, diffDb(refund.db, db), { isAdmin: true, login: 'poster' }), 'account.move', refund.id).signing_user, 1);
    inv = invoice(db); const fallbackDraft = write(inv.db, 'account.move', inv.id, { invoice_user_id: null }); db = postMove(fallbackDraft, inv.id); assert.equal(read(db, 'account.move', inv.id).signing_user, 1);
    assert.equal(read(applyDiff(fallbackDraft, diffDb(fallbackDraft, db), { isAdmin: true, login: 'poster' }), 'account.move', inv.id).signing_user, 1);
    assert.throws(() => applyDiff(fallbackDraft, diffDb(fallbackDraft, rawMove(db, inv.id, { signing_user: 2 })), { isAdmin: true, login: 'poster' }), /Signing User/);
    setActor(null); inv = invoice(db); db = postMove(inv.db, inv.id); assert.equal(read(db, 'account.move', inv.id).signing_user, null);
  } finally { setActor(null); }
});

test('signature setting, employee field and form visibility use the document company', () => {
  let db = seed(); assert.equal(Boolean(read(db, 'res.company', 1).sign_invoice), false);
  db = write(db, 'res.company', 1, { sign_invoice: true });
  const c2 = createCompany(db, { name: 'Branch' }); db = c2.db;
  const second = c2.id; assert.equal(Boolean(read(db, 'res.company', second).sign_invoice), false);
  const tabs = (company_id) => models['account.move'].form.tabs({ move_type: 'out_invoice', company_id }, db);
  const fields = (company_id) => tabs(company_id).find((t) => t.label === 'Other Info').groups.flatMap((g) => g.fields);
  assert.ok(fields(1).includes('signing_user')); assert.ok(!fields(second).includes('signing_user'));
  assert.equal(models['hr.employee'].fields.sign_signature.type, 'binary');
});

test('PDF embeds bounded PNG with alpha, skips invalid images and respects company and move type', async () => {
  let db = seed(); db = write(db, 'res.company', 1, { sign_invoice: true });
  db = write(db, 'hr.employee', 2, { sign_signature: file(png()) });
  let inv = invoice(db); db = write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 }); db = postMove(db, inv.id, { login: 'manager', isAdmin: true });
  const move = read(db, 'account.move', inv.id);
  const pdf = await generateInvoicePdf(db, move, { lang: 'en' }); const source = pdf.toString('latin1');
  assert.match(source, /\/Subtype\s*\/Image/); assert.match(source, /\/SMask/);
  assert.equal(validPdfImage(png()), true); assert.equal(validPdfImage(Buffer.alloc(600000)), false); assert.equal(validPdfImage(Buffer.from('invalid')), false);
  assert.throws(() => write(db, 'hr.employee', 2, { sign_signature: file(Buffer.from('invalid')) }), /Signature must be a PNG or JPEG image/);
  const originalWarn = console.warn; const warnings = [];
  let invalid;
  try { console.warn = (message) => warnings.push(message); invalid = await generateInvoicePdf(db, { ...move, signing_signature: file(Buffer.from('invalid')) }, { lang: 'en' }); }
  finally { console.warn = originalWarn; }
  assert.equal(warnings.length, 1); assert.doesNotMatch(invalid.toString('latin1'), /\/Subtype\s*\/Image/);
  db = write(db, 'hr.employee', 2, { sign_signature: null });
  await generateInvoicePdf(db, move, { lang: 'en' });
  db = write(db, 'hr.employee', 2, { sign_signature: file(png()) }); db = write(db, 'res.company', 1, { sign_invoice: false });
  const off = await generateInvoicePdf(db, move, { lang: 'en' }); assert.doesNotMatch(off.toString('latin1'), /\/Subtype\s*\/Image/);
});


test('JPEG signature embeds directly and stored blobs are resolved', async () => {
  const jpeg = Buffer.from('/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==', 'base64');
  assert.equal(validPdfImage(jpeg), true);
  let db = seed(); db = write(db, 'res.company', 1, { sign_invoice: true });
  db = { ...db, records: { ...db.records, 'hr.employee': db.records['hr.employee'].map((e) => e.id === 2 ? { ...e, sign_signature: { name: 'sig.jpg', type: 'image/jpeg', size: jpeg.length, blob: 'a'.repeat(32) } } : e) } };
  const inv = invoice(db); db = write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 }); db = postMove(db, inv.id, { login: 'manager', isAdmin: true });
  const pdf = await generateInvoicePdf(db, read(db, 'account.move', inv.id), { blobs: { get: () => ({ data: jpeg }) } });
  assert.match(pdf.toString('latin1'), /\/DCTDecode/);
});

test('company isolation and non-customer reports omit the image', async () => {
  let db = seed(); db = write(db, 'res.company', 1, { sign_invoice: true }); db = write(db, 'hr.employee', 2, { sign_signature: file(png()) });
  const branch = createCompany(db, { name: 'Branch' }); db = branch.db;
  const inv = invoice(db, branch.id); db = write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 }); db = postMove(db, inv.id, { login: 'manager', isAdmin: true });
  const move = read(db, 'account.move', inv.id);
  assert.doesNotMatch((await generateInvoicePdf(db, move)).toString('latin1'), /\/Subtype\s*\/Image/);
  const vendor = { ...move, company_id: 1, move_type: 'in_invoice' };
  assert.doesNotMatch((await generateInvoicePdf(db, vendor)).toString('latin1'), /\/Subtype\s*\/Image/);
});


test('browser print shows the signer only for enabled customer invoices with an image', async () => {
  register(new URL('../scripts/jsx-loader.mjs', import.meta.url));
  const { setupDom } = await import('./test-support/dom.js');
  setupDom();
  const { initStore, commit } = await import('./store.js');
  const { PrintDoc } = await import('./views/PrintDoc.jsx');
  await initStore();
  let db = seed(); db = write(db, 'res.company', 1, { sign_invoice: true });
  db = write(db, 'hr.employee', 2, { sign_signature: file(png()) });
  const inv = invoice(db); db = write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 }); db = postMove(db, inv.id, { login: 'manager', isAdmin: true });
  await commit(db);
  const html = renderToStaticMarkup(React.createElement(PrintDoc, { model: 'account.move', id: inv.id }));
  assert.match(html, /paper-signature/); assert.ok(html.includes(read(db, 'hr.employee', 2).name));
  db = write(db, 'res.company', 1, { sign_invoice: false }); await commit(db);
  assert.doesNotMatch(renderToStaticMarkup(React.createElement(PrintDoc, { model: 'account.move', id: inv.id })), /paper-signature/);
  db = write(db, 'res.company', 1, { sign_invoice: true });
  db = write(db, 'hr.employee', 2, { sign_signature: null }); await commit(db);
  assert.match(renderToStaticMarkup(React.createElement(PrintDoc, { model: 'account.move', id: inv.id })), /paper-signature/);
});

test('unsupported and oversized raster inputs are rejected before embedding', () => {
  const palette = Buffer.from(png()); palette[25] = 3;
  const interlaced = Buffer.from(png()); interlaced[28] = 1;
  const oversized = Buffer.from(png()); oversized.writeUInt32BE(2001, 16);
  const corrupt = Buffer.from(png()); corrupt[41] ^= 255;
  for (const bytes of [palette, interlaced, oversized, corrupt, Buffer.alloc(512 * 1024 + 1)]) assert.equal(validPdfImage(bytes), false);
});



test('indexed PNG saves and remains visible in HTML while the PDF warns once', async () => {
  const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); }
    return (crc ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8); out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 3;
  const indexed = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('PLTE', Buffer.from([255, 0, 0])), chunk('IDAT', deflateSync(Buffer.from([0, 0]))), chunk('IEND', Buffer.alloc(0))]);
  let db = write(seed(), 'res.company', 1, { sign_invoice: true });
  db = write(db, 'hr.employee', 2, { sign_signature: file(indexed) });
  const inv = invoice(db); db = postMove(write(inv.db, 'account.move', inv.id, { invoice_user_id: 2 }), inv.id, { login: 'manager', isAdmin: true });
  const { commit } = await import('./store.js'); const { PrintDoc } = await import('./views/PrintDoc.jsx');
  await commit(db);
  assert.match(renderToStaticMarkup(React.createElement(PrintDoc, { model: 'account.move', id: inv.id })), /paper-signature/);
  const previous = console.warn; const warnings = []; let pdf;
  try { console.warn = (message) => warnings.push(message); pdf = await generateInvoicePdf(db, read(db, 'account.move', inv.id)); }
  finally { console.warn = previous; }
  assert.equal(warnings.length, 1); assert.doesNotMatch(pdf.toString('latin1'), /\/Subtype\s*\/Image/);
});
