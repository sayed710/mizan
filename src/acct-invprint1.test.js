import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { setupDom, find } = await import('./test-support/dom.js');
const { seed } = await import('./seed.js');
const { create, read, search, write, aggregate } = await import('./orm.js');
const { initStore, commit } = await import('./store.js');
const { models } = await import('./registry.js');
const { applyDiff, diffDb } = await import('./sync.js');
const {
  postMove,
  resetMove,
  resequenceMoves,
  invoicePdfRewriteToken,
  payMove,
  creditNote,
  salesInvoiceView,
  creditNoteView,
  purchaseInvoiceView,
  vendorRefundView,
} = await import('./models/accounting.js');
const { createCompany, accountInCompany, documentTaxBreakdown, restrictRecords } = await import('./models/company.js');
const { invoiceTaxTotals } = await import('./models/ledger.js');
const { upsertCurrencyRate } = await import('./models/currency.js');
const { amountInWords } = await import('./models/payments.js');
const { invoiceQrPayload, invoiceQrSettingsForCompany, INVOICE_QR_OPTIONS } = await import('./models/qr.js');
const { isSectionOrNote, taxSnapshot, defaultTaxRepartitionLines } = await import('./models/taxes.js');
const {
  preparePrintInvoiceLines,
  invoiceTotalInWords,
  invoiceCompanyCurrencyTaxes,
} = await import('./models/invoicePrint.js');
const { runSendMoves, sendMovesWizard, invoicePdfAttachment } = await import('./models/invoiceSend.js');
const { safeInvoicePdfFilename } = await import('./models/vendorBillMail.js');
const { openBlobs } = await import('../server/blobs.js');
const { sendDocument: sendDocumentRaw, recordSent, withDocumentSendLock, documentSendLockCount } = await import('../server/mail.js');
/** Like the server route, minus the commit: the staged PDF bytes are written right away (see INVPRINT1-14 for the staging itself). */
const sendDocument = async (cfg, db, user, payload, opts) => {
  const out = await sendDocumentRaw(cfg, db, user, payload, opts);
  if (out.pendingBlob) opts.blobs.put(out.pendingBlob.type, out.pendingBlob.bytes, out.pendingBlob.id);
  return out;
};
const { generateInvoicePdf, invoicePdfFingerprint, resolveInvoicePdfQr } = await import('../server/invoicePdf.js');
const { openInstallments } = await import('./models/finance.js');
const downloadMoves = salesInvoiceView.listActions.find((a) => a.label === 'Download').run;
const reactProps = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];
const { translate, setLang } = await import('./i18n.js');
const { toCsv } = await import('./csv.js');
const { buildXlsx, readXlsx } = await import('./xlsx.js');
const { PrintDoc } = await import('./views/PrintDoc.jsx');
const { FormView } = await import('./views/FormView.jsx');
const { changeFormValue } = await import('./views/formDefaults.js');
const { visibleListColumns } = await import('./views/List.jsx');
const { Pivot } = await import('./views/Pivot.jsx');
const { Graph, measuresOf, formatMeasure } = await import('./views/Graph.jsx');
const { exportFields, exportTable } = await import('./views/ExportDialog.jsx');
const { Settings, validateCompanySettingWrite } = await import('./views/Settings.jsx');

await initStore();

async function renderPrintHtml(db, model, id, lang = 'en') {
  return withSession(async () => {
    setupDom();
    globalThis.location = { href: 'http://localhost/', hash: '', replace(h) { this.hash = h; }, reload() {} };
    setLang(lang);
    try {
      await commit(db);
      return renderToStaticMarkup(React.createElement(PrintDoc, { model, id }));
    } finally {
      setLang('en');
    }
  });
}

async function mountComponent(db, element, fn) {
  return await withSession(async () => {
    setupDom();
    await commit(db);
    const host = globalThis.document.createElement('div');
    host.ownerDocument = globalThis.document;
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(element);
      });
      return await fn({ host, root });
    } finally {
      await act(async () => {
        root.unmount();
      });
    }
  });
}

async function withSession(fn) {
  const prevStorage = globalThis.localStorage;
  const prevLocation = globalThis.location;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  globalThis.location = { href: 'http://localhost/', hash: '', replace(h) { this.hash = h; }, reload() {} };
  try {
    return await fn();
  } finally {
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
    if (prevLocation === undefined) delete globalThis.location;
    else globalThis.location = prevLocation;
  }
}

function readPdfLiteralString(src, startParen) {
  const bytes = [];
  let depth = 1;
  let i = startParen + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i];
    if (ch === '\\') {
      const next = src[i + 1];
      if (next === 'n') { bytes.push(10); i += 2; continue; }
      if (next === 'r') { bytes.push(13); i += 2; continue; }
      if (next === 't') { bytes.push(9); i += 2; continue; }
      if (next === '(' || next === ')' || next === '\\') { bytes.push(next.charCodeAt(0)); i += 2; continue; }
      if (/[0-7]/.test(next)) {
        const oct = src.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(parseInt(oct, 8));
        i += 1 + oct.length;
        continue;
      }
      bytes.push(next.charCodeAt(0));
      i += 2;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) break;
    }
    bytes.push(ch.charCodeAt(0) & 0xff);
    i++;
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let j = 2; j < bytes.length; j += 2) out += String.fromCharCode((bytes[j] << 8) | bytes[j + 1]);
    return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

function extractPdfActualTexts(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const texts = [];
  for (const m of raw.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const body = m[2];
    if (!body.includes('stream\n') || !body.includes('\nendstream')) continue;
    const objStart = pdfBuffer.indexOf(Buffer.from(m[0].slice(0, 40), 'latin1'));
    const rawStart = pdfBuffer.indexOf(Buffer.from('stream\n', 'latin1'), objStart) + 7;
    const rawEnd = pdfBuffer.indexOf(Buffer.from('\nendstream', 'latin1'), rawStart);
    let data = pdfBuffer.subarray(rawStart, rawEnd);
    if (body.includes('/FlateDecode')) data = inflateSync(data);
    const txt = data.toString('latin1');
    let idx = 0;
    while ((idx = txt.indexOf('/ActualText', idx)) !== -1) {
      const paren = txt.indexOf('(', idx);
      if (paren === -1) break;
      texts.push(readPdfLiteralString(txt, paren));
      idx = paren + 1;
    }
  }
  return texts.join('\n');
}

function extractSmtpAttachments(lines) {
  const raw = lines.join('\n');
  const mixed = /boundary="([^"]+)"/.exec(raw);
  if (!mixed) return [];
  const boundary = mixed[1];
  const parts = raw.split(new RegExp(`--${boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:--)?`));
  const out = [];
  for (const part of parts) {
    const split = part.indexOf('\n\n');
    if (split === -1) continue;
    const hdr = part.slice(0, split);
    const body = part.slice(split + 2).trim();
    const fnMatch = /filename="([^"]+)"/i.exec(hdr);
    if (!fnMatch) continue;
    const b64 = body.replace(/\s+/g, '');
    out.push({ filename: fnMatch[1], content: Buffer.from(b64, 'base64') });
  }
  return out;
}

function fakeSmtp() {
  const seen = [];
  let lines = [];
  const srv = net.createServer((sock) => {
    let dataMode = false;
    let authStep = 0;
    let buf = '';
    sock.write('220 localhost ESMTP FakeSMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (buf.includes('\r\n')) {
        const idx = buf.indexOf('\r\n');
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (dataMode) {
          if (line === '.') {
            dataMode = false;
            seen.push(lines.slice());
            lines = [];
            sock.write('250 2.0.0 OK queued\r\n');
          } else {
            lines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }
        if (authStep === 1) {
          authStep = 2;
          sock.write('334 UGFzc3dvcmQ6\r\n');
          continue;
        }
        if (authStep === 2) {
          authStep = 0;
          sock.write('235 2.7.0 Authentication successful\r\n');
          continue;
        }
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          sock.write('250-localhost\r\n250 AUTH PLAIN LOGIN\r\n');
        } else if (upper === 'AUTH LOGIN') {
          authStep = 1;
          sock.write('334 VXNlcm5hbWU6\r\n');
        } else if (upper.startsWith('AUTH PLAIN')) {
          sock.write('235 2.7.0 Authentication successful\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO')) {
          sock.write('250 2.1.5 Ok\r\n');
        } else if (upper === 'DATA') {
          dataMode = true;
          sock.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          sock.write('221 Bye\r\n');
          sock.end();
        } else {
          sock.write('250 Ok\r\n');
        }
      }
    });
  });
  return {
    seen,
    listen: () => new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(srv.address().port))),
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

function findFixtures(db, companyId = 1) {
  const company = read(db, 'res.company', companyId);
  const partner = search(db, 'res.partner').find((p) => !p.company_id || p.company_id === companyId) ?? read(db, 'res.partner', 1);
  const saleJournal = search(db, 'account.journal').find((j) => j.type === 'sale' && j.company_id === companyId)
    ?? search(db, 'account.journal').find((j) => j.type === 'sale' && !j.company_id);
  const purchJournal = search(db, 'account.journal').find((j) => j.type === 'purchase' && j.company_id === companyId)
    ?? search(db, 'account.journal').find((j) => j.type === 'purchase' && !j.company_id);
  const accounts = search(db, 'account.account').filter((a) => accountInCompany(a, companyId));
  const revAcc = accounts.find((a) => ['income', 'income_other'].includes(a.account_type));
  const expAcc = accounts.find((a) => ['expense', 'expense_direct_cost', 'expense_other'].includes(a.account_type));
  const saleTax = search(db, 'account.tax').find((t) => t.type_tax_use === 'sale' && (!t.company_id || t.company_id === companyId));
  const purchTax = search(db, 'account.tax').find((t) => t.type_tax_use === 'purchase' && (!t.company_id || t.company_id === companyId));
  return { company, partner, saleJournal, purchJournal, revAcc, expAcc, saleTax, purchTax };
}

const wizardDefaults = (spec) => Object.fromEntries((spec.fields ?? []).map((f) => [f.name, f.default]));

function createOutInvoice(db, {
  companyId = 1,
  currencyId = null,
  rateOverride = null,
  date = '2026-06-15',
  partnerId = null,
  lines = null,
  qrCodeMethod = undefined,
} = {}) {
  const { company, partner, saleJournal, revAcc, saleTax } = findFixtures(db, companyId);
  const curId = currencyId ?? company.currency_id;
  const taxPart = saleTax ? taxSnapshot(saleTax, db) : { tax: 0 };
  const payload = {
    move_type: 'out_invoice',
    company_id: companyId,
    partner_id: partnerId ?? partner.id,
    journal_id: saleJournal.id,
    currency_id: curId,
    invoice_date: date,
    accounting_date: date,
    ...(rateOverride != null ? { invoice_currency_rate: rateOverride } : {}),
    ...(qrCodeMethod !== undefined ? { qr_code_method: qrCodeMethod } : {}),
    invoice_line_ids: lines ?? [
      {
        name: 'Consulting Services',
        account_id: revAcc.id,
        qty: 2,
        price_unit: 500,
        ...taxPart,
      },
    ],
  };
  const out = create(db, 'account.move', payload, { company_id: companyId });
  return { ...out, record: read(out.db, 'account.move', out.id) };
}

test('INVPRINT1-1: display_invoice_amount_total_words prints English & Arabic total in words in PDF, PrintDoc, and Settings (multi-company isolated)', async () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Branch Co' });
  db = c2.db;
  const c2Id = c2.record?.id ?? search(db, 'res.company').find((c) => c.name === 'Branch Co').id;

  const { partner } = findFixtures(db, 1);
  db = write(db, 'res.partner', partner.id, { lang: 'en' });
  let res = createOutInvoice(db, { companyId: 1 });
  db = postMove(res.db, res.id);
  const inv1 = read(db, 'account.move', res.id);

  let inv2Res = createOutInvoice(db, { companyId: c2Id });
  db = postMove(inv2Res.db, inv2Res.id);
  const inv2 = read(db, 'account.move', inv2Res.id);

  const cur = read(db, 'res.currency', inv1.currency_id);
  const unitName = cur.currency_unit_label || cur.full_name || cur.name;
  const expectedEn = amountInWords(inv1.amount_total, unitName, { lang: 'en' });
  const expectedAr = amountInWords(inv1.amount_total, unitName, { lang: 'ar' });
  assert.ok(expectedEn.length > 5 && expectedAr.length > 5);
  assert.notEqual(expectedEn, expectedAr);
  assert.ok(/[\u0600-\u06FF]/.test(expectedAr), 'Arabic amount in words must use Arabic script');

  // Default off: omitted from PDF and PrintDoc
  assert.equal(invoiceTotalInWords(db, inv1, read(db, 'res.company', 1), 'en'), null);
  const pdfOff = await generateInvoicePdf(db, inv1, { lang: 'en' });
  const textOff = extractPdfActualTexts(pdfOff);
  assert.ok(!textOff.includes(expectedEn), 'Should not print total in words when setting is off');

  // Enable via Settings helper only on Company 1
  validateCompanySettingWrite(db, 1, { display_invoice_amount_total_words: true });
  db = write(db, 'res.company', 1, { display_invoice_amount_total_words: true });

  const c1After = read(db, 'res.company', 1);
  const c2After = read(db, 'res.company', c2Id);
  assert.equal(c1After.display_invoice_amount_total_words, true);
  assert.equal(Boolean(c2After.display_invoice_amount_total_words), false);

  // Company 1 English PDF & PrintDoc include English total in words
  const pdfEn = await generateInvoicePdf(db, inv1, { lang: 'en' });
  const textEn = extractPdfActualTexts(pdfEn);
  assert.ok(textEn.includes('Total amount in words'), 'English PDF should include Total amount in words label');
  assert.ok(textEn.includes(expectedEn), `English PDF should include "${expectedEn}"`);

  const htmlEn = await renderPrintHtml(db, 'account.move', inv1.id, 'en');
  assert.ok(htmlEn.includes('Total amount in words') && htmlEn.includes(expectedEn), 'PrintDoc EN shows total in words');

  // Partner language = ar or explicit lang='ar' prints Arabic total in words
  db = write(db, 'res.partner', partner.id, { lang: 'ar' });
  const pdfArDefaultLang = await generateInvoicePdf(db, read(db, 'account.move', inv1.id));
  const textAr = extractPdfActualTexts(pdfArDefaultLang);
  assert.ok(textAr.includes(translate('Total amount in words', 'ar')), 'Arabic PDF should include Arabic label');
  assert.ok(textAr.includes(expectedAr), `Arabic PDF should include "${expectedAr}"`);

  const htmlAr = await renderPrintHtml(db, 'account.move', inv1.id, 'ar');
  assert.ok(htmlAr.includes(expectedAr), 'PrintDoc AR shows Arabic total in words');

  // Company 2 remains off
  assert.equal(invoiceTotalInWords(db, inv2, c2After, 'en'), null);
  const htmlC2 = await renderPrintHtml(db, 'account.move', inv2.id, 'en');
  assert.ok(!htmlC2.includes('Total amount in words'));

  // Settings UI renders checkboxes for both print settings
  await mountComponent(db, React.createElement(Settings), async ({ host }) => {
    const html = host.textContent;
    assert.ok(html.includes('Total amount in words'), 'Settings UI shows Total amount in words setting');
    assert.ok(html.includes('Taxes in company currency'), 'Settings UI shows Taxes in company currency setting');
    const wordsCb = find(host, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'display_invoice_amount_total_words');
    const taxCb = find(host, (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'display_invoice_tax_company_currency');
    assert.ok(wordsCb && taxCb, 'Both setting checkboxes rendered with expected ids');
    assert.equal(wordsCb.checked, true);
    assert.equal(taxCb.checked, false);
    const bad = validateCompanySettingWrite(db, 1, { display_invoice_tax_company_currency: 'not-bool' });
    assert.ok(typeof bad === 'string' && bad.length > 0, 'Setting validator rejects non-boolean value');
    assert.equal(validateCompanySettingWrite(db, 1, { display_invoice_tax_company_currency: true }), null);
  });
});

test('INVPRINT1-2: display_invoice_tax_company_currency converts taxes at invoice rate & invoice_currency_rate override (foreign only, multi-company isolated)', async () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Second Co' });
  db = c2.db;
  const c2Id = c2.record?.id ?? search(db, 'res.company').find((c) => c.name === 'Second Co').id;
  const c1 = read(db, 'res.company', 1);
  const compCur = read(db, 'res.currency', c1.currency_id);
  const foreignCur = search(db, 'res.currency').find((c) => c.id !== compCur.id && c.id !== db.settings?.base_currency_id && c.active !== false);
  assert.ok(foreignCur, 'Seed must contain an active foreign currency');

  db = upsertCurrencyRate(db, foreignCur.id, { date: '2026-06-01', rate: 2.0 });
  db = write(db, 'res.company', 1, { display_invoice_tax_company_currency: true });

  // Domestic currency invoice -> no company-currency tax conversion shown
  const domRes = createOutInvoice(db, { companyId: 1, currencyId: compCur.id });
  db = postMove(domRes.db, domRes.id);
  const domInv = read(db, 'account.move', domRes.id);
  const domTaxes = documentTaxBreakdown(db, domInv, domInv.invoice_line_ids ?? []);
  assert.equal(invoiceCompanyCurrencyTaxes(db, domInv, read(db, 'res.company', 1), domTaxes), null);

  // Foreign currency invoice with invoice_currency_rate override (rate = 4 units foreign per 1 compCur -> factor = 0.25)
  const fxRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: foreignCur.id,
    rateOverride: 4.0,
    date: '2026-06-15',
  });
  db = postMove(fxRes.db, fxRes.id);
  const fxInv = read(db, 'account.move', fxRes.id);
  const fxTaxes = documentTaxBreakdown(db, fxInv, fxInv.invoice_line_ids ?? []);
  assert.ok(fxTaxes.length > 0 && (fxInv.amount_tax ?? 0) > 0);

  const info = invoiceCompanyCurrencyTaxes(db, fxInv, read(db, 'res.company', 1), fxTaxes);
  assert.ok(info, 'Company currency tax breakdown must be returned for foreign invoice');
  assert.equal(info.companyCurrency.id, compCur.id);
  assert.equal(info.breakdownCompany.length, fxTaxes.length);
  // Tax is divided by override rate 4.0 (NOT dated rate 2.0)
  const expectedCompTax = +(fxInv.amount_tax / 4.0).toFixed(2);
  assert.equal(info.totalTaxCompany, expectedCompTax);

  const pdfFx = await generateInvoicePdf(db, fxInv, { lang: 'en' });
  const textFx = extractPdfActualTexts(pdfFx);
  assert.ok(textFx.includes(`Amount (${compCur.name})`), 'PDF shows company currency tax header column');
  assert.ok(textFx.includes(`Taxes (${compCur.name})`), 'PDF shows company currency taxes summary row');

  const htmlFx = await renderPrintHtml(db, 'account.move', fxInv.id, 'en');
  assert.ok(htmlFx.includes(compCur.name) && htmlFx.includes(expectedCompTax.toFixed(2)), 'PrintDoc displays converted company currency tax');

  // Company 2 has setting off -> null even on foreign invoice
  const c2FxRes = createOutInvoice(db, { companyId: c2Id, currencyId: foreignCur.id, rateOverride: 4.0, date: '2026-06-15' });
  db = postMove(c2FxRes.db, c2FxRes.id);
  const c2FxInv = read(db, 'account.move', c2FxRes.id);
  assert.equal(invoiceCompanyCurrencyTaxes(db, c2FxInv, read(db, 'res.company', c2Id), documentTaxBreakdown(db, c2FxInv, c2FxInv.invoice_line_ids ?? [])), null);
});

test('INVPRINT1-3: section/subsection collapse_composition and collapse_prices only affect PDF/PrintDoc, leaving accounting intact', async () => {
  let db = seed();
  const { partner, saleJournal, revAcc, saleTax } = findFixtures(db, 1);
  const taxPart = saleTax ? taxSnapshot(saleTax, db) : { tax: 0 };

  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [
      { display_type: 'line_section', name: 'Hidden Composition Bundle', collapse_composition: true, collapse_prices: false },
      { name: 'Hidden Component A', account_id: revAcc.id, qty: 1, price_unit: 300, ...taxPart },
      { display_type: 'line_subsection', name: 'Inner Subsection', collapse_composition: false, collapse_prices: false },
      { name: 'Hidden Component B', account_id: revAcc.id, qty: 1, price_unit: 200, ...taxPart },
      { display_type: 'line_section', name: 'Hidden Prices Package', collapse_composition: false, collapse_prices: true },
      { name: 'Visible Component C', account_id: revAcc.id, qty: 2, price_unit: 250, ...taxPart },
      { display_type: 'line_note', name: 'Thank you for your business.' },
    ],
  }, { company_id: 1 });
  db = postMove(invRes.db, invRes.id);
  const inv = read(db, 'account.move', invRes.id);

  // Accounting totals & journal items stay 100% full (300 + 200 + 500 = 1000 untaxed)
  assert.equal(inv.amount_untaxed, 1000);
  const postedLines = inv.line_ids ?? [];
  const totalCredits = +postedLines.reduce((s, l) => s + (l.credit || 0), 0).toFixed(2);
  assert.equal(totalCredits, inv.amount_total, 'Journal items preserve full total regardless of collapse settings');

  // Helper check
  const printLines = preparePrintInvoiceLines(inv.invoice_line_ids);
  const visiblePrintLines = printLines.filter((e) => e.visible);
  const bundle = visiblePrintLines.find((e) => e.line.name === 'Hidden Composition Bundle');
  const pkg = visiblePrintLines.find((e) => e.line.name === 'Hidden Prices Package');
  assert.equal(bundle.subtotalAmount, 500);
  assert.equal(pkg.subtotalAmount, 500);
  assert.ok(!visiblePrintLines.some((e) => e.line.name === 'Hidden Component A'));
  assert.ok(!visiblePrintLines.some((e) => e.line.name === 'Inner Subsection'));
  assert.ok(!visiblePrintLines.some((e) => e.line.name === 'Hidden Component B'));
  const compC = visiblePrintLines.find((e) => e.line.name === 'Visible Component C');
  assert.ok(compC && compC.hidePrices === true);

  // PDF check
  const pdf = await generateInvoicePdf(db, inv, { lang: 'en' });
  const pdfText = extractPdfActualTexts(pdf);
  assert.ok(pdfText.includes('Hidden Composition Bundle'));
  assert.ok(!pdfText.includes('Hidden Component A'), 'Collapsed section component A must be hidden in PDF');
  assert.ok(!pdfText.includes('Hidden Component B'), 'Collapsed section component B must be hidden in PDF');
  assert.ok(pdfText.includes('Hidden Prices Package'));
  assert.ok(pdfText.includes('Visible Component C'));
  assert.ok(!pdfText.includes('250.00'), 'Component unit price 250.00 should be hidden under collapse_prices');

  // PrintDoc HTML check
  const html = await renderPrintHtml(db, 'account.move', inv.id, 'en');
  assert.ok(html.includes('Hidden Composition Bundle'));
  assert.ok(!html.includes('Hidden Component A'));
  assert.ok(html.includes('Hidden Prices Package'));
  assert.ok(html.includes('Visible Component C'));
  assert.ok(!html.includes('>250.00<'), 'PrintDoc hides unit price of collapse_prices component');
  assert.ok(html.includes('500.00'), 'PrintDoc renders section subtotals (500.00)');

  // Subsection collapse on its own (top section not collapsed)
  const subRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [
      { display_type: 'line_section', name: 'Top Section' },
      { display_type: 'line_subsection', name: 'Sub Hidden', collapse_composition: true },
      { name: 'Sub Comp 1', account_id: revAcc.id, qty: 1, price_unit: 120, tax: 0 },
      { display_type: 'line_subsection', name: 'Sub Normal' },
      { name: 'Sub Comp 2', account_id: revAcc.id, qty: 1, price_unit: 80, tax: 0 },
    ],
  }, { company_id: 1 });
  const subPrint = preparePrintInvoiceLines(read(subRes.db, 'account.move', subRes.id).invoice_line_ids).filter((e) => e.visible);
  assert.ok(!subPrint.some((e) => e.line.name === 'Sub Comp 1'));
  assert.equal(subPrint.find((e) => e.line.name === 'Sub Hidden').subtotalAmount, 120);
  assert.equal(subPrint.find((e) => e.line.name === 'Top Section').subtotalAmount, 200);
  assert.ok(subPrint.some((e) => e.line.name === 'Sub Comp 2'));
  assert.equal(isSectionOrNote({ display_type: 'line_subsection' }), true);

  // FormView Lines UI exposes Add a subsection & Hide Composition / Hide Prices checkboxes on draft sections
  const draftInv = createOutInvoice(db, {
    companyId: 1,
    lines: [
      { display_type: 'line_section', name: 'UI Section', collapse_composition: false, collapse_prices: false },
      { name: 'UI Item', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 0 },
    ],
  });
  db = draftInv.db;
  const formLeaf = { key: 'invoices', model: 'account.move', ...salesInvoiceView };
  await mountComponent(db, React.createElement(FormView, {
    leaf: formLeaf,
    id: draftInv.record.id,
    base: '#/accounting/invoices',
    params: new URLSearchParams('view=form'),
  }), async ({ host }) => {
    assert.ok(host.textContent.includes('Add a subsection'), 'Draft invoice Lines shows Add a subsection');
    assert.ok(host.textContent.includes('Hide Composition'), 'Section row shows Hide Composition');
    assert.ok(host.textContent.includes('Hide Prices'), 'Section row shows Hide Prices');
  });
});

test('INVPRINT1-4: per-invoice qr_code_method defaults from company invoice_qr, overrides per invoice, renders in PDF/PrintDoc, and sync guards enforce rules', async () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'EPC Company' });
  db = c2.db;
  const c2Id = c2.record?.id ?? search(db, 'res.company').find((c) => c.name === 'EPC Company').id;
  const eurCur = search(db, 'res.currency').find((c) => c.name === 'EUR');
  db = upsertCurrencyRate(db, eurCur.id, { date: '2026-06-01', rate: 0.9 });
  db = write(db, 'res.company', 1, { invoice_qr: 'zatca', vat: '300000000000003', company_iban: 'SA0380000000608010167519' });
  db = write(db, 'res.company', c2Id, { invoice_qr: 'epc', company_iban: 'DE89370400440532013000' });

  // Multi-company defaults
  const invC1 = createOutInvoice(db, { companyId: 1, currencyId: eurCur.id });
  db = invC1.db;
  assert.equal(invC1.record.qr_code_method, 'zatca');

  const invC2 = createOutInvoice(db, { companyId: c2Id, currencyId: eurCur.id });
  db = invC2.db;
  assert.equal(invC2.record.qr_code_method, 'epc');
  assert.deepEqual(INVOICE_QR_OPTIONS.map(([v]) => v), ['zatca', 'epc']);

  // Override C1 invoice from zatca -> epc and generate PDF + PrintDoc
  db = write(db, 'account.move', invC1.record.id, { qr_code_method: 'epc' });
  db = postMove(db, invC1.record.id);
  const postedC1 = read(db, 'account.move', invC1.record.id);
  assert.equal(postedC1.qr_code_method, 'epc');

  const c1Obj = read(db, 'res.company', 1);
  const qrResolved = invoiceQrSettingsForCompany(db, c1Obj, postedC1);
  assert.equal(qrResolved.invoice_qr, 'epc');
  const qrPayload = invoiceQrPayload(qrResolved, c1Obj, postedC1, 'EUR', db);
  assert.ok(qrPayload && qrPayload.startsWith('BCD\n002\n1\nSCT'), 'Invoice override must produce EPC SEPA QR payload despite company=zatca');

  const pdfEpc = await generateInvoicePdf(db, postedC1, { lang: 'en' });
  const htmlEpc = await renderPrintHtml(db, 'account.move', postedC1.id, 'en');
  assert.ok(htmlEpc.includes('EPC') || htmlEpc.includes('SCT') || htmlEpc.includes('Scan to pay'), 'PrintDoc uses invoice EPC method');

  // Another invoice on C1 with method cleared to null omits QR even though company.invoice_qr = 'zatca'
  const invNoQr = createOutInvoice(db, { companyId: 1, qrCodeMethod: null });
  db = postMove(invNoQr.db, invNoQr.record.id);
  const postedNoQr = read(db, 'account.move', invNoQr.record.id);
  assert.equal(postedNoQr.qr_code_method, null);
  assert.equal(invoiceQrSettingsForCompany(db, read(db, 'res.company', 1), postedNoQr).invoice_qr, null);
  const pdfNoQr = await generateInvoicePdf(db, postedNoQr, { lang: 'en' });
  const htmlNoQr = await renderPrintHtml(db, 'account.move', postedNoQr.id, 'en');
  assert.notEqual(pdfEpc.byteLength, pdfNoQr.byteLength);
  assert.ok(!htmlNoQr.includes('qr-box') && !htmlNoQr.includes('ZATCA QR') && !htmlNoQr.includes('EPC / SEPA'), 'Null qr_code_method suppresses QR in PrintDoc');

  // Cannot mutate qr_code_method once posted
  assert.throws(() => write(db, 'account.move', postedC1.id, { qr_code_method: 'zatca' }), /Posted entries cannot be edited/);

  // Offline diffDb + applyDiff without ctx.internal
  const serverDb = write(seed(), 'res.company', 1, { invoice_qr: 'zatca' });
  const adminUser = { ...read(serverDb, 'res.users', 1), isAdmin: true };
  let clientDb = serverDb;
  const draftOk = createOutInvoice(clientDb, { companyId: 1, qrCodeMethod: 'epc' });
  clientDb = draftOk.db;
  const synced = applyDiff(serverDb, diffDb(serverDb, clientDb), { user: adminUser });
  assert.equal(read(synced, 'account.move', draftOk.record.id).qr_code_method, 'epc');

  // Guard rejects invalid qr_code_method & qr_code_method on vendor bills via applyDiff (no ctx.internal)
  assert.throws(() => {
    const forged = structuredClone(clientDb);
    const row = forged.records['account.move'].find((r) => r.id === draftOk.record.id);
    row.qr_code_method = 'invalid_qr';
    applyDiff(clientDb, diffDb(clientDb, forged), { user: adminUser });
  }, /qr_code_method/);

  const { partner, purchJournal, expAcc } = findFixtures(clientDb, 1);
  const billRes = create(clientDb, 'account.move', {
    move_type: 'in_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: purchJournal.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Expense', account_id: expAcc.id, qty: 1, price_unit: 100, tax: 0 }],
  }, { company_id: 1 });
  db = billRes.db;
  assert.throws(() => {
    const forgedBill = structuredClone(db);
    forgedBill.records['account.move'].find((r) => r.id === billRes.id).qr_code_method = 'zatca';
    applyDiff(db, diffDb(db, forgedBill), { user: adminUser });
  }, /QR Code Method is only valid on customer invoices/);
});

test('INVPRINT1-5: invoice_pdf_report_file stored on Send, reused across re-sends/downloads, discarded on reset to draft, recreated on re-send, cancel keeps null, sync guards enforce rules', async () => {
  const smtp = fakeSmtp();
  const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:');
  const blobs = openBlobs(sql);

  try {
    let db = seed();
    const { partner } = findFixtures(db, 1);
    db = write(db, 'res.partner', partner.id, { email: 'customer@example.com' });
    db = write(db, 'res.company', 1, {
      mail_host: '127.0.0.1',
      mail_port: port,
      mail_user: 'mailer@example.com',
      mail_from: 'mailer@example.com',
      display_invoice_amount_total_words: false,
    });
    const invRes = createOutInvoice(db, { companyId: 1 });
    db = postMove(invRes.db, invRes.id);
    const inv = read(db, 'account.move', invRes.id);
    assert.equal(inv.invoice_pdf_report_file, undefined);

    const cfg = {
      host: '127.0.0.1',
      port,
      secure: false,
      user: 'mailer@example.com',
      pass: 'secret',
      from: 'mailer@example.com',
    };
    const wiz1 = sendMovesWizard(db, inv);
    const attField1 = wiz1.fields.find((f) => f.name === 'attachments').default;
    assert.equal(attField1[0].stored, undefined);

    // 1st Send -> generates PDF and stores it on invoice_pdf_report_file
    const run1 = runSendMoves(db, inv, { ...wizardDefaults(wiz1), download: false });
    const sent1 = await sendDocument(cfg, run1.db, { name: 'Admin', isAdmin: true }, {
      model: 'account.move',
      id: inv.id,
      send: run1.emailPayloads[inv.id],
    }, {
      blobs,
      writeOptions: { company_id: 1 },
    });
    assert.equal(sent1.status, 200);
    db = sent1.db;

    const readFileBytes = (f) => {
      if (f?.blob) {
        const stored = blobs.get(f.blob);
        return stored ? Buffer.from(stored.data) : null;
      }
      return f?.data ? Buffer.from(String(f.data).split(',')[1] ?? '', 'base64') : null;
    };
    const afterSend1 = read(db, 'account.move', inv.id);
    assert.ok(afterSend1.invoice_pdf_report_file, 'invoice_pdf_report_file must be populated after Send');
    assert.equal(afterSend1.invoice_pdf_report_file.type, 'application/pdf');
    assert.ok(afterSend1.invoice_pdf_report_file.blob, 'Stored PDF file must store a blob id');
    assert.equal(afterSend1.invoice_pdf_report_file.data, undefined, 'Stored PDF must never store inline base64 data');

    const storedBytes1 = readFileBytes(afterSend1.invoice_pdf_report_file);
    assert.ok(storedBytes1 && storedBytes1.subarray(0, 4).toString('latin1') === '%PDF');
    const smtpPdf1 = extractSmtpAttachments(smtp.seen[0]).find((a) => a.filename.endsWith('.pdf'));
    assert.ok(Buffer.compare(smtpPdf1.content, storedBytes1) === 0, 'SMTP attachment matches stored PDF byte-for-byte');

    // Toggle company setting after send: later Send + Download must still reuse exact stored bytes!
    db = write(db, 'res.company', 1, { display_invoice_amount_total_words: true });

    const attMeta = invoicePdfAttachment(afterSend1);
    assert.equal(attMeta.stored, true);
    const wiz2 = sendMovesWizard(db, afterSend1);
    const attField2 = wiz2.fields.find((f) => f.name === 'attachments').default;
    assert.equal(attField2[0].stored, true);
    assert.equal(attField2[0].size, afterSend1.invoice_pdf_report_file.size);

    // 2nd Send -> exact same bytes sent over SMTP and same stored file kept
    const run2 = runSendMoves(db, afterSend1, { ...wizardDefaults(wiz2), download: false });
    const sent2 = await sendDocument(cfg, run2.db, { name: 'Admin', isAdmin: true }, {
      model: 'account.move',
      id: inv.id,
      send: run2.emailPayloads[inv.id],
    }, {
      blobs,
      writeOptions: { company_id: 1 },
    });
    assert.equal(sent2.status, 200);
    db = sent2.db;
    const afterSend2 = read(db, 'account.move', inv.id);
    assert.equal(afterSend2.invoice_pdf_report_file.size, afterSend1.invoice_pdf_report_file.size);
    const smtpPdf2 = extractSmtpAttachments(smtp.seen[1]).find((a) => a.filename.endsWith('.pdf'));
    assert.ok(Buffer.compare(smtpPdf2.content, storedBytes1) === 0, 'Second Send must reuse exact stored PDF bytes');

    // recordSent merges concurrency-safely and preserves invoice_pdf_report_file
    const reReadSnap = db;
    const stamped = recordSent(reReadSnap, reReadSnap, db, { user: read(db, 'res.users', 1) }, { document: { model: 'account.move', id: inv.id } });
    assert.equal(read(stamped.db, 'account.move', inv.id).invoice_pdf_report_file.size, afterSend1.invoice_pdf_report_file.size);

    // Download action & runSendMoves (download mode) return stored PDF attachment instead of generating new PrintDoc route
    const printBtn = models['account.move'].form.buttons.find((b) => b.label === 'Print');
    const btnOut = printBtn.run(db, read(db, 'account.move', inv.id));
    assert.ok(Buffer.compare(readFileBytes(btnOut.download), storedBytes1) === 0);
    assert.equal(btnOut.go, undefined);

    const runDownload = runSendMoves(db, read(db, 'account.move', inv.id), { ...wizardDefaults(sendMovesWizard(db, read(db, 'account.move', inv.id))), download: true, email: false });
    assert.ok(Buffer.compare(readFileBytes(runDownload.download), storedBytes1) === 0);

    const htmlWithStored = await renderPrintHtml(db, 'account.move', inv.id, 'en');
    assert.ok(htmlWithStored.includes('Download Stored PDF') && htmlWithStored.includes('/api/blob/'));

    // Reset to Draft -> discards invoice_pdf_report_file
    const resetRes = resetMove(db, inv.id);
    db = resetRes.db;
    const afterReset = read(db, 'account.move', inv.id);
    assert.equal(afterReset.state, 'draft');
    assert.equal(afterReset.invoice_pdf_report_file, null, 'Reset to draft must discard stored PDF');

    // Re-post before re-sending: no stored PDF yet, Print falls back to print route
    db = postMove(db, inv.id);
    const reposted = read(db, 'account.move', inv.id);
    assert.equal(reposted.invoice_pdf_report_file, null);
    assert.ok(printBtn.run(db, reposted).go.includes(`/print/account.move/${inv.id}`));

    // Re-send -> generates a NEW PDF (now includes total in words because setting was turned on!)
    const wiz3 = sendMovesWizard(db, reposted);
    const attField3 = wiz3.fields.find((f) => f.name === 'attachments').default;
    assert.equal(attField3[0].stored, undefined);
    const run3 = runSendMoves(db, reposted, { ...wizardDefaults(wiz3), download: false });
    const sent3 = await sendDocument(cfg, run3.db, { name: 'Admin', isAdmin: true }, {
      model: 'account.move',
      id: inv.id,
      send: run3.emailPayloads[inv.id],
    }, {
      blobs,
      writeOptions: { company_id: 1 },
    });
    assert.equal(sent3.status, 200);
    db = sent3.db;
    const afterResend = read(db, 'account.move', inv.id);
    assert.ok(afterResend.invoice_pdf_report_file);
    const storedBytes3 = readFileBytes(afterResend.invoice_pdf_report_file);
    assert.ok(Buffer.compare(storedBytes3, storedBytes1) !== 0, 'Re-send after reset creates a new PDF');
    assert.ok(extractPdfActualTexts(storedBytes3).includes('Total amount in words'));

    // Cancel path: reset to draft and Cancel keeps state='cancel' and invoice_pdf_report_file=null
    db = resetMove(db, inv.id).db;
    const cancelBtn = models['account.move'].form.buttons.find((b) => b.label === 'Cancel');
    db = cancelBtn.run(db, read(db, 'account.move', inv.id)).db;
    const cancelled = read(db, 'account.move', inv.id);
    assert.equal(cancelled.state, 'cancel');
    assert.equal(cancelled.invoice_pdf_report_file, null);

    // Offline diffDb + applyDiff (no ctx.internal) for invoice_pdf_report_file:
    // Only the server send path (invoicePdfRewriteToken) may set invoice_pdf_report_file; ordinary client/sync writes are rejected.
    let syncBase = seed();
    const sInv = createOutInvoice(syncBase, { companyId: 1 });
    syncBase = postMove(sInv.db, sInv.id);
    const validPdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
    const storedValidBlob = blobs.put('application/pdf', validPdfBytes);
    const validBlobFile = {
      name: 'INV-2026-00001.pdf',
      type: 'application/pdf',
      size: storedValidBlob.size,
      blob: storedValidBlob.id,
    };
    const forgeMoveDiff = (baseDb, id, patch) => {
      const forged = structuredClone(baseDb);
      const row = forged.records['account.move'].find((r) => r.id === id);
      Object.assign(row, patch);
      return diffDb(baseDb, forged);
    };

    // 1) Client/sync write attempting to plant a blob-backed invoice_pdf_report_file without server token is rejected
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, { invoice_pdf_report_file: validBlobFile }), {
        user: read(syncBase, 'res.users', 1),
      });
    }, /only be generated by the server/);

    // 2) Client/sync write attempting to store inline base64 data URL is rejected
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: {
          name: 'inline.pdf',
          type: 'application/pdf',
          size: validPdfBytes.length,
          data: `data:application/pdf;base64,${validPdfBytes.toString('base64')}`,
        },
      }), { user: read(syncBase, 'res.users', 1) });
    }, /valid PDF/);

    // 3) Server-authorized send path (invoicePdfRewriteToken) persists { name, type, size, blob }
    const serverWritten = write(syncBase, 'account.move', sInv.record.id, {
      invoice_pdf_report_file: validBlobFile,
    }, { invoicePdfToken: invoicePdfRewriteToken });
    const syncedPosted = applyDiff(syncBase, diffDb(syncBase, serverWritten), {
      user: read(syncBase, 'res.users', 1),
      invoicePdfToken: invoicePdfRewriteToken,
    });
    assert.equal(read(syncedPosted, 'account.move', sInv.record.id).invoice_pdf_report_file.blob, storedValidBlob.id);

    // Sync reset-to-draft clearing PDF passes guard without server token
    const clientReset = resetMove(syncedPosted, sInv.record.id).db;
    const syncedReset = applyDiff(syncedPosted, diffDb(syncedPosted, clientReset), { user: read(syncedPosted, 'res.users', 1) });
    assert.equal(read(syncedReset, 'account.move', sInv.record.id).invoice_pdf_report_file, null);

    // 4) Wrong MIME type
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: { ...validBlobFile, type: 'text/plain' },
      }), { user: read(syncBase, 'res.users', 1) });
    }, /application\/pdf/);

    // 5) Storing PDF on draft move
    assert.throws(() => {
      const dRes = createOutInvoice(syncBase, { companyId: 1 });
      applyDiff(dRes.db, forgeMoveDiff(dRes.db, dRes.id, { invoice_pdf_report_file: validBlobFile }), {
        user: read(dRes.db, 'res.users', 1),
        invoicePdfToken: invoicePdfRewriteToken,
      });
    }, /only valid on posted/);

    // 6) Replacing stored PDF while posted (even with forged blob id)
    assert.throws(() => {
      applyDiff(syncedPosted, forgeMoveDiff(syncedPosted, sInv.record.id, {
        invoice_pdf_report_file: { ...validBlobFile, name: 'REPLACED.pdf' },
      }), { user: read(syncedPosted, 'res.users', 1) });
    }, /cannot be replaced while the invoice is posted/);

    // 7) Resetting posted->draft without discarding stored PDF
    assert.throws(() => {
      applyDiff(syncedPosted, forgeMoveDiff(syncedPosted, sInv.record.id, { state: 'draft' }), { user: read(syncedPosted, 'res.users', 1) });
    }, /only valid on posted/);

    // 8) Forged bad blob id / invalid size rejected by cleanValue / validateInvoicePdfFile guard
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: { ...validBlobFile, blob: 'not-a-32-hex-id' },
      }), { user: read(syncBase, 'res.users', 1), invoicePdfToken: invoicePdfRewriteToken });
    }, /Invalid value for account\.move\.invoice_pdf_report_file|valid PDF/);

    // 8b) Removing stored PDF while posted without renumbering is rejected, and direct write() without token is rejected
    assert.throws(() => {
      applyDiff(syncedPosted, forgeMoveDiff(syncedPosted, sInv.record.id, {
        invoice_pdf_report_file: null,
      }), { user: read(syncedPosted, 'res.users', 1) });
    }, /cannot be removed while the invoice is posted/);
    assert.throws(() => {
      write(syncBase, 'account.move', sInv.record.id, { invoice_pdf_report_file: validBlobFile });
    }, /only be generated by the server/);

    // 9) If stored blob is missing, wrong MIME, or lacks %PDF magic bytes, sendDocument regenerates the PDF
    const nonPdfBlob = blobs.put('application/pdf', Buffer.from('NOT-A-PDF-HEADER', 'latin1'));
    const wrongMimeBlob = blobs.put('text/plain', validPdfBytes);
    for (const badFile of [
      { name: 'missing.pdf', type: 'application/pdf', size: 100, blob: 'f'.repeat(32) },
      { name: 'badmagic.pdf', type: 'application/pdf', size: nonPdfBlob.size, blob: nonPdfBlob.id },
      { name: 'wrongmime.pdf', type: 'application/pdf', size: wrongMimeBlob.size, blob: wrongMimeBlob.id },
    ]) {
      let regenDb = write(syncBase, 'res.partner', read(syncBase, 'account.move', sInv.record.id).partner_id, { email: 'regen@example.com' });
      regenDb = write(regenDb, 'account.move', sInv.record.id, { invoice_pdf_report_file: badFile }, { invoicePdfToken: invoicePdfRewriteToken });
      const wizRegen = sendMovesWizard(regenDb, read(regenDb, 'account.move', sInv.record.id));
      const runRegen = runSendMoves(regenDb, read(regenDb, 'account.move', sInv.record.id), { ...wizardDefaults(wizRegen), download: false });
      const regenOut = await sendDocument(cfg, runRegen.db, { name: 'Admin', isAdmin: true }, {
        model: 'account.move',
        id: sInv.record.id,
        send: runRegen.emailPayloads[sInv.record.id],
      }, { blobs, writeOptions: { company_id: 1 } });
      assert.equal(regenOut.status, 200);
      const healed = read(regenOut.db, 'account.move', sInv.record.id).invoice_pdf_report_file;
      assert.notEqual(healed.blob, badFile.blob, 'Corrupt or missing blob must be regenerated on send');
      const healedBytes = readFileBytes(healed);
      assert.ok(healedBytes && healedBytes.subarray(0, 4).toString('latin1') === '%PDF');
    }
  } finally {
    sql.close();
    await smtp.close();
  }
});

test('INVPRINT1-6: amount_untaxed_signed and amount_residual_signed across invoice/credit note/bill/refund, foreign currency with rate override, optional lists, Pivot, Graph, CSV & XLSX exports', async () => {
  let db = seed();
  const c1 = read(db, 'res.company', 1);
  const compCur = read(db, 'res.currency', c1.currency_id);
  const foreignCur = search(db, 'res.currency').find((c) => c.id !== compCur.id && c.id !== db.settings?.base_currency_id && c.active !== false);
  db = upsertCurrencyRate(db, foreignCur.id, { date: '2026-06-01', rate: 2.0 });

  const { partner, saleJournal, purchJournal, revAcc, expAcc, saleTax, purchTax } = findFixtures(db, 1);
  const saleTaxPart = saleTax ? taxSnapshot(saleTax, db) : { tax: 0 };
  const purchTaxPart = purchTax ? taxSnapshot(purchTax, db) : { tax: 0 };

  // 1) Foreign-currency customer invoice with rate override = 4.0 (untaxed 400 fx -> +100 company)
  const invRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: foreignCur.id,
    rateOverride: 4.0,
    date: '2026-06-15',
    lines: [{ name: 'FX Sale', account_id: revAcc.id, qty: 1, price_unit: 400, ...saleTaxPart }],
  });
  db = invRes.db;
  // Draft residual signed equals company total before posting/payment
  const draftInv = read(db, 'account.move', invRes.id);
  assert.equal(draftInv.amount_untaxed_signed, 100);
  assert.equal(draftInv.amount_residual_signed, draftInv.amount_total_signed);

  db = postMove(db, invRes.id);
  const postedInv = read(db, 'account.move', invRes.id);
  assert.equal(postedInv.amount_untaxed_signed, 100);
  assert.ok(postedInv.amount_residual_signed > 100 || postedInv.amount_residual_signed === 100);
  assert.equal(postedInv.amount_residual_signed, postedInv.amount_total_signed);

  // Partial payment reduces residual proportionally in company currency
  db = payMove(db, postedInv.id, postedInv.amount_residual / 2, '2026-06-16');
  const halfPaidInv = read(db, 'account.move', postedInv.id);
  assert.equal(halfPaidInv.amount_residual_signed, +(postedInv.amount_total_signed / 2).toFixed(2));

  // 2) Customer Credit Note (out_refund) -> negative signs
  const cnWizard = creditNote(db, postedInv);
  db = cnWizard.db ?? db;
  // Also create direct out_refund in company currency to test clean exact values
  const crRes = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    currency_id: compCur.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Credit', account_id: revAcc.id, qty: 1, price_unit: 200, ...saleTaxPart }],
  }, { company_id: 1 });
  db = postMove(crRes.db, crRes.id);
  const cr = read(db, 'account.move', crRes.id);
  assert.equal(cr.amount_untaxed_signed, -200);
  assert.equal(cr.amount_residual_signed, cr.amount_total_signed);
  assert.ok(cr.amount_residual_signed < 0);

  // 3) Vendor Bill (in_invoice) -> negative signs (foreign rate override = 2.5, 500 fx -> -200 comp)
  const billRes = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: purchJournal.id,
    currency_id: foreignCur.id,
    invoice_currency_rate: 2.5,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Bill Item', account_id: expAcc.id, qty: 1, price_unit: 500, ...purchTaxPart }],
  }, { company_id: 1 });
  db = postMove(billRes.db, billRes.id);
  const bill = read(db, 'account.move', billRes.id);
  assert.equal(bill.amount_untaxed_signed, -200);
  assert.equal(bill.amount_residual_signed, bill.amount_total_signed);
  assert.ok(bill.amount_residual_signed < 0);

  // 4) Vendor Refund (in_refund) -> positive signs
  const refRes = create(db, 'account.move', {
    move_type: 'in_refund',
    company_id: 1,
    partner_id: partner.id,
    journal_id: purchJournal.id,
    currency_id: compCur.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Refund Item', account_id: expAcc.id, qty: 1, price_unit: 150, ...purchTaxPart }],
  }, { company_id: 1 });
  db = postMove(refRes.db, refRes.id);
  const refund = read(db, 'account.move', refRes.id);
  assert.equal(refund.amount_untaxed_signed, 150);
  assert.equal(refund.amount_residual_signed, refund.amount_total_signed);
  assert.ok(refund.amount_residual_signed > 0);

  // Optional columns exposed in all 4 views (sales, credit note, purchase, vendor refund) and hidden by default
  for (const v of [salesInvoiceView, creditNoteView, purchaseInvoiceView, vendorRefundView]) {
    assert.ok(v.optionalList.includes('amount_untaxed_signed'), `${v.title} must expose amount_untaxed_signed optionally`);
    assert.ok(v.optionalList.includes('amount_residual_signed'), `${v.title} must expose amount_residual_signed optionally`);
    assert.ok(!v.list.includes('amount_untaxed_signed') && !v.list.includes('amount_residual_signed'));
    const colsOff = await withSession(() => visibleListColumns(v, db, {}));
    assert.ok(!colsOff.cols.includes('amount_untaxed_signed') && !colsOff.cols.includes('amount_residual_signed'));
    const colsOn = await withSession(() => visibleListColumns(v, db, { amount_untaxed_signed: true, amount_residual_signed: true }));
    assert.ok(colsOn.cols.includes('amount_untaxed_signed') && colsOn.cols.includes('amount_residual_signed'));
  }

  // Pivot & Graph measures include Untaxed Amount Signed and Amount Due Signed
  const graphMeasures = measuresOf('account.move');
  assert.ok(graphMeasures.some(([n, l]) => n === 'amount_untaxed_signed' && l === 'Untaxed Amount Signed'));
  assert.ok(graphMeasures.some(([n, l]) => n === 'amount_residual_signed' && l === 'Amount Due Signed'));

  const recordsForAnalytics = [halfPaidInv, cr, bill, refund];
  assert.equal(aggregate(recordsForAnalytics.filter((r) => r.move_type === 'out_invoice'), 'amount_untaxed_signed', 'account.move'), 100);
  assert.equal(aggregate(recordsForAnalytics.filter((r) => r.move_type === 'out_refund'), 'amount_untaxed_signed', 'account.move'), -200);
  assert.equal(aggregate(recordsForAnalytics.filter((r) => r.move_type === 'in_invoice'), 'amount_untaxed_signed', 'account.move'), -200);
  assert.equal(aggregate(recordsForAnalytics.filter((r) => r.move_type === 'in_refund'), 'amount_untaxed_signed', 'account.move'), 150);

  const pivotHtml = renderToStaticMarkup(React.createElement(Pivot, {
    db,
    model: 'account.move',
    records: recordsForAnalytics,
    groupBy: ['move_type'],
    listFields: salesInvoiceView.listFields,
  }));
  assert.ok(pivotHtml.includes('Untaxed Amount Signed') || pivotHtml.includes('Amount Due Signed'));

  const graphHtml = renderToStaticMarkup(React.createElement(Graph, {
    db,
    model: 'account.move',
    records: recordsForAnalytics,
    groupBy: ['move_type'],
    listFields: salesInvoiceView.listFields,
  }));
  assert.ok(graphHtml.includes('Untaxed Amount Signed') || graphHtml.includes('Amount Due Signed'));
  assert.ok(formatMeasure('account.move', 'amount_untaxed_signed', 100).includes('100'));

  // ExportDialog fields & CSV/XLSX export include both columns when chosen
  const expFields = exportFields('account.move', false, { lang: 'en', labels: salesInvoiceView.listLabels });
  assert.ok(expFields.some((f) => f.path === 'amount_untaxed_signed'));
  assert.ok(expFields.some((f) => f.path === 'amount_residual_signed'));

  const { rows, columnTypes } = exportTable(
    db,
    'account.move',
    recordsForAnalytics,
    ['display_name', 'move_type', 'amount_untaxed_signed', 'amount_residual_signed'],
    false,
    { ...salesInvoiceView.listLabels, amount_untaxed_signed: 'Tax Excluded', amount_residual_signed: 'Amount Due' },
    salesInvoiceView.optionalList,
  );
  assert.deepEqual(rows[0], ['Number', 'Type', 'Tax Excluded', 'Amount Due']);
  assert.equal(rows.length, 5);
  assert.equal(rows[1][2], 100);
  assert.equal(rows[2][2], -200);
  assert.equal(rows[3][2], -200);
  assert.equal(rows[4][2], 150);

  const csvText = toCsv(rows);
  assert.ok(csvText.includes('Tax Excluded') && csvText.includes('Amount Due'));
  assert.ok(csvText.includes('-200') && csvText.includes('150'));

  const xlsxBytes = buildXlsx(rows, { sheetName: 'Invoices', columnTypes });
  const parsedXlsx = readXlsx(xlsxBytes);
  assert.deepEqual(parsedXlsx.rows[0], ['Number', 'Type', 'Tax Excluded', 'Amount Due']);
  assert.equal(parsedXlsx.rows[1][2], 100);
  assert.equal(parsedXlsx.rows[2][2], -200);
});

test('INVPRINT1-7: Arabic i18n translations cover all new UI labels & dark mode has no hardcoded screen UI colors', () => {
  const requiredLabels = [
    'Total amount in words',
    'Display the total amount spelled out in words on invoice and bill PDFs.',
    'Taxes in company currency',
    'Display tax amounts converted to company currency on foreign-currency invoice PDFs.',
    'Tax Breakdown',
    'Payment QR Codes',
    'QR Code Method',
    'Download Stored PDF',
    'Hide Composition',
    'Hide Prices',
    'Add a subsection',
    'Amount Due',
    'QR Code Method is only valid on customer invoices and credit notes',
    'Stored invoice PDF must have application/pdf MIME type',
    'Stored invoice PDF is only valid on posted invoices',
  ];
  for (const label of requiredLabels) {
    const ar = translate(label, 'ar');
    assert.notEqual(ar, label, `Missing Arabic translation for: ${label}`);
    assert.ok(/[\u0600-\u06FF]/.test(ar), `Arabic translation for "${label}" should contain Arabic text`);
  }

  // Dark mode safety: verify our screen CSS additions in src/views.css avoid hardcoded hex/rgb colors
  const viewsCss = fs.readFileSync(new URL('./views.css', import.meta.url), 'utf8');
  const sectionBlock = viewsCss.slice(viewsCss.indexOf('.o2m-section-opts'));
  assert.ok(sectionBlock.includes('var(--muted)'), 'Section toggle uses CSS variable');
  assert.ok(!/#[0-9a-f]{3,8}|rgb\(/i.test(sectionBlock.split('\n')[0]), 'No hardcoded hex/rgb in section toggle rule');
});

test('INVPRINT1-8 (Finding 2): signedCompanyResidual matches ledger booked residual across FX partial payment, rounding boundary, and 3-decimal company currency', () => {
  let db = seed();
  const c1 = read(db, 'res.company', 1);
  const compCur = read(db, 'res.currency', c1.currency_id);
  const foreignCur = search(db, 'res.currency').find((c) => c.id !== compCur.id && c.id !== db.settings?.base_currency_id && c.active !== false);
  // Rate 2.0 on invoice date (100 FX = 50 compCur), then rate 4.0 on payment date (50 FX paid)
  db = upsertCurrencyRate(db, foreignCur.id, { date: '2026-06-01', rate: 2.0 });
  db = upsertCurrencyRate(db, foreignCur.id, { date: '2026-06-20', rate: 4.0 });
  const { revAcc } = findFixtures(db, 1);

  const fxInvRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: foreignCur.id,
    date: '2026-06-10',
    lines: [{ name: 'FX Service', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(fxInvRes.db, fxInvRes.id);
  // Partial payment at different exchange rate (2026-06-20, rate=4.0)
  db = payMove(db, fxInvRes.id, 50, '2026-06-20');
  const afterPartial = read(db, 'account.move', fxInvRes.id);
  const ledgerOpen = openInstallments(db, afterPartial, 'receivable', '2026-12-31').reduce((s, d) => s + d.amount, 0);
  assert.equal(afterPartial.amount_residual_signed, ledgerOpen, 'FX partial payment at different rate matches openInstallments');
  assert.equal(afterPartial.amount_residual_signed, 25);

  // Fractional allocation at rounding boundary (100.00 / 3 = 33.33 booked, 33.34 paid -> 66.66 residual, not 66.67)
  const fracInvRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: foreignCur.id,
    rateOverride: 3.0,
    date: '2026-06-10',
    lines: [{ name: 'Boundary', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 0 }],
  });
  db = postMove(fracInvRes.db, fracInvRes.id);
  // Invoice booked = round(100 / 3) = 33.33; pay 33.34 FX -> allocated round(33.34 * 33.33 / 100) = 11.11 -> residual 22.22
  db = payMove(db, fracInvRes.id, 33.34, '2026-06-10');
  const fracAfter = read(db, 'account.move', fracInvRes.id);
  const fracLedgerOpen = openInstallments(db, fracAfter, 'receivable', '2026-12-31').reduce((s, d) => s + d.amount, 0);
  assert.equal(fracAfter.amount_residual_signed, fracLedgerOpen);
  assert.equal(fracAfter.amount_residual_signed, 22.22);

  // Unpaid invoice in 3-decimal company currency preserves 3 decimals (not rounded to 2 decimals)
  const kwdRes = create(db, 'res.currency', { name: 'KWD', symbol: 'KD', rounding: 0.001, active: true, rate_ids: [{ date: '0001-01-01', rate: 1 }] });
  db = kwdRes.db;
  const kwdCo = createCompany(db, { name: 'Kuwait Co', currency_id: kwdRes.id });
  db = kwdCo.db;
  const kwdCoId = kwdCo.record?.id ?? search(db, 'res.company').find((c) => c.name === 'Kuwait Co').id;
  db = write(db, 'res.company', kwdCoId, { currency_id: kwdRes.id });
  const kwdFix = findFixtures(db, kwdCoId);
  const kwdInvRes = createOutInvoice(db, {
    companyId: kwdCoId,
    currencyId: kwdRes.id,
    lines: [{ name: 'KWD Line', account_id: kwdFix.revAcc.id, qty: 1, price_unit: 10.125, tax: 0 }],
  });
  db = postMove(kwdInvRes.db, kwdInvRes.id);
  const kwdInv = read(db, 'account.move', kwdInvRes.id);
  assert.equal(kwdInv.amount_residual_signed, 10.125, 'Unpaid 3-decimal company currency keeps 3 decimals');

  // Inbound credit note in 3-decimal currency keeps negative sign and 3 decimals
  const kwdCn = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: kwdCoId,
    partner_id: kwdFix.partner.id,
    journal_id: kwdFix.saleJournal.id,
    currency_id: kwdRes.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'KWD Credit', account_id: kwdFix.revAcc.id, qty: 1, price_unit: 4.375, tax: 0 }],
  }, { company_id: kwdCoId });
  db = postMove(kwdCn.db, kwdCn.id);
  assert.equal(read(db, 'account.move', kwdCn.id).amount_residual_signed, -4.375);

  // FX partial payment on a vendor bill (payable) at different rate matches -openInstallments
  const { partner, purchJournal, expAcc } = findFixtures(db, 1);
  const fxBillRes = create(db, 'account.move', {
    move_type: 'in_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: purchJournal.id,
    currency_id: foreignCur.id,
    invoice_date: '2026-06-10',
    accounting_date: '2026-06-10',
    invoice_line_ids: [{ name: 'FX Bill', account_id: expAcc.id, qty: 1, price_unit: 100, tax: 0 }],
  }, { company_id: 1 });
  db = postMove(fxBillRes.db, fxBillRes.id);
  db = payMove(db, fxBillRes.id, 50, '2026-06-20');
  const billAfter = read(db, 'account.move', fxBillRes.id);
  const payableOpen = openInstallments(db, billAfter, 'payable', '2026-12-31').reduce((s, d) => s + d.amount, 0);
  assert.equal(billAfter.amount_residual_signed, -payableOpen);
  assert.equal(billAfter.amount_residual_signed, -25);
});

test('INVPRINT1-9 (Findings 3 & 15): amountInWords uses document currency decimals (0/3 decimals) and correct Arabic thousands grammar', async () => {
  let db = seed();
  const kwdRes = create(db, 'res.currency', { name: 'KWD', symbol: 'KD', rounding: 0.001, currency_unit_label: 'Dinars', active: true });
  db = kwdRes.db;
  const jpyRes = create(db, 'res.currency', { name: 'JPY', symbol: '¥', rounding: 1, currency_unit_label: 'Yen', active: true });
  db = jpyRes.db;
  const kwdCur = read(db, 'res.currency', kwdRes.id);
  const jpyCur = read(db, 'res.currency', jpyRes.id);

  // 3-decimal currency (KWD) preserves 10.125 -> 125/1000
  assert.equal(amountInWords(10.125, kwdCur, { lang: 'en' }), 'Ten Dinars and 125/1000');
  assert.equal(amountInWords(10.125, kwdCur, { lang: 'ar' }), 'عشرة دينار و125/1000');
  // 0-decimal currency (JPY) omits fraction
  assert.equal(amountInWords(1250, jpyCur, { lang: 'en' }), 'One Thousand Two Hundred Fifty Yen');
  assert.equal(amountInWords(1250, jpyCur, { lang: 'ar' }), 'ألف ومائتان وخمسون Yen');
  // Legacy cheque string call still uses 2 decimals
  assert.equal(amountInWords(1234.5, 'Dollars'), 'One Thousand Two Hundred Thirty-Four Dollars and 50/100');

  // Arabic grammar for thousands: 1000, 2000, 3000-10000, 11000, 15000, 100000, 200000, 2500000
  assert.equal(amountInWords(1000, 'Dollars', { lang: 'ar' }), 'ألف دولار و00/100');
  assert.equal(amountInWords(2000, 'Dollars', { lang: 'ar' }), 'ألفان دولار و00/100');
  assert.equal(amountInWords(3000, 'Dollars', { lang: 'ar' }), 'ثلاثة آلاف دولار و00/100');
  assert.equal(amountInWords(5000, 'Dollars', { lang: 'ar' }), 'خمسة آلاف دولار و00/100');
  assert.equal(amountInWords(10000, 'Dollars', { lang: 'ar' }), 'عشرة آلاف دولار و00/100');
  assert.equal(amountInWords(11000, 'Dollars', { lang: 'ar' }), 'أحد عشر ألفاً دولار و00/100');
  assert.equal(amountInWords(15000, 'Dollars', { lang: 'ar' }), 'خمسة عشر ألفاً دولار و00/100');
  assert.equal(amountInWords(100000, 'Dollars', { lang: 'ar' }), 'مائة ألف دولار و00/100');
  assert.equal(amountInWords(103000, 'Dollars', { lang: 'ar' }), 'مائة وثلاثة آلاف دولار و00/100');
  assert.equal(amountInWords(111000, 'Dollars', { lang: 'ar' }), 'مائة وأحد عشر ألفاً دولار و00/100');
  assert.equal(amountInWords(200000, 'Dollars', { lang: 'ar' }), 'مائتا ألف دولار و00/100');
  assert.equal(amountInWords(2500000, 'Dollars', { lang: 'ar' }), 'مليونان وخمسمائة ألف دولار و00/100');

  // Invoice print helper & PDF/PrintDoc render 3-decimal KWD and 0-decimal JPY totals accurately
  db = write(db, 'res.company', 1, { display_invoice_amount_total_words: true });
  const { revAcc } = findFixtures(db, 1);
  const kwdInvRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: kwdRes.id,
    rateOverride: 0.3,
    lines: [{ name: 'KWD Item', account_id: revAcc.id, qty: 1, price_unit: 10.125, tax: 0 }],
  });
  db = postMove(kwdInvRes.db, kwdInvRes.id);
  const kwdInv = read(db, 'account.move', kwdInvRes.id);
  const company = read(db, 'res.company', 1);
  assert.equal(invoiceTotalInWords(db, kwdInv, company, 'en'), 'Ten Dinars and 125/1000');
  const kwdPdf = await generateInvoicePdf(db, kwdInv, { lang: 'en' });
  assert.ok(extractPdfActualTexts(kwdPdf).includes('Ten Dinars and 125/1000'));
  const kwdHtml = await renderPrintHtml(db, 'account.move', kwdInv.id, 'en');
  assert.ok(kwdHtml.includes('Ten Dinars and 125/1000'));

  const jpyInvRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: jpyRes.id,
    rateOverride: 150,
    lines: [{ name: 'JPY Item', account_id: revAcc.id, qty: 1, price_unit: 1250, tax: 0 }],
  });
  db = postMove(jpyInvRes.db, jpyInvRes.id);
  const jpyInv = read(db, 'account.move', jpyInvRes.id);
  assert.equal(invoiceTotalInWords(db, jpyInv, company, 'en'), 'One Thousand Two Hundred Fifty Yen');

  // Unlabelled currency (no currency_unit_label) throws in shared amountInWords and omits invoice total in words
  const unlabelledRes = create(db, 'res.currency', { name: 'TST', full_name: 'Test Unitless', rounding: 0.01, active: true, rate_ids: [{ date: '0001-01-01', rate: 1 }] });
  db = unlabelledRes.db;
  const unlabelledCur = read(db, 'res.currency', unlabelledRes.id);
  assert.throws(() => amountInWords(10, unlabelledCur, { lang: 'en' }), /unit name/i);
  const unlabelledInvRes = createOutInvoice(db, {
    companyId: 1,
    currencyId: unlabelledRes.id,
    rateOverride: 1,
    lines: [{ name: 'Unlabelled Item', account_id: revAcc.id, qty: 1, price_unit: 10, tax: 0 }],
  });
  db = postMove(unlabelledInvRes.db, unlabelledInvRes.id);
  const unlabelledInv = read(db, 'account.move', unlabelledInvRes.id);
  assert.equal(invoiceTotalInWords(db, unlabelledInv, company, 'en'), null);
});

test('INVPRINT1-10 (Findings 4 & 11): company tax rows reconcile with booked/draft totals across tax groups, mixed discount, biggest_tax, and refund repartitions', async () => {
  let db = seed();
  const c1 = read(db, 'res.company', 1);
  const compCur = read(db, 'res.currency', c1.currency_id);
  const foreignCur = search(db, 'res.currency').find((c) => c.id !== compCur.id && c.id !== db.settings?.base_currency_id && c.active !== false);
  db = write(db, 'res.company', 1, {
    display_invoice_tax_company_currency: true,
    invoice_cash_rounding_enabled: true,
  });

  const { partner, saleJournal, revAcc, saleTax } = findFixtures(db, 1);
  const taxAccId = saleTax?.invoice_repartition_line_ids?.find((r) => r.repartition_type === 'tax')?.account_id
    ?? search(db, 'account.account').find((a) => a.account_type === 'liability_current' && (!a.company_id || a.company_id === 1))?.id;
  const tagA = create(db, 'account.account.tag', { name: 'Ref Tax Tag A', applicability: 'taxes' });
  db = tagA.db;
  const tagB = create(db, 'account.account.tag', { name: 'Ref Tax Tag B', applicability: 'taxes' });
  db = tagB.db;
  const tags = search(db, 'account.account.tag').filter((tg) => tg.applicability === 'taxes');
  const invTag = tags[0]?.id;
  const refTagA = tagA.id;
  const refTagB = tagB.id;

  // Two distinct taxes with different invoice (single 100% split) vs refund (60%/40% split) repartitions
  const t1Res = create(db, 'account.tax', {
    name: 'Tax Alpha 10%',
    amount: 10,
    type_tax_use: 'sale',
    company_id: 1,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: taxAccId, ...(invTag ? { tag_ids: [invTag] } : {}) },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 60, account_id: taxAccId, ...(refTagA ? { tag_ids: [refTagA] } : {}) },
      { repartition_type: 'tax', factor_percent: 40, account_id: taxAccId, ...(refTagB ? { tag_ids: [refTagB] } : {}) },
    ],
  });
  db = t1Res.db;
  const t2Res = create(db, 'account.tax', {
    name: 'Tax Beta 5%',
    amount: 5,
    type_tax_use: 'sale',
    company_id: 1,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: taxAccId },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: taxAccId },
    ],
  });
  db = t2Res.db;
  const tax1 = read(db, 'account.tax', t1Res.id);
  const tax2 = read(db, 'account.tax', t2Res.id);

  // Mixed early-payment discount term (2% discount, discount_tax_computation='mixed')
  const mixedTerm = create(db, 'account.payment.term', {
    name: 'Mixed 2%',
    early_discount: true,
    discount_percent: 2,
    discount_days: 10,
    discount_tax_computation: 'mixed',
    line_ids: [{ value_type: 'percent', value: 100, nb_days: 30 }],
  });
  db = mixedTerm.db;

  // Biggest-tax cash rounding (step 0.05)
  const bigRound = create(db, 'account.cash.rounding', {
    name: 'Biggest 0.05',
    rounding: 0.05,
    rounding_method: 'HALF-UP',
    strategy: 'biggest_tax',
  });
  db = bigRound.db;

  // 1) Two independently rounded tax groups + mixed discount + biggest_tax cash rounding (draft & posted)
  const fxInvRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    currency_id: foreignCur.id,
    invoice_currency_rate: 3.0,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_payment_term_id: mixedTerm.id,
    invoice_cash_rounding_id: bigRound.id,
    invoice_line_ids: [
      { name: 'Item 1', account_id: revAcc.id, qty: 1, price_unit: 10.17, ...taxSnapshot(tax1, db) },
      { name: 'Item 2', account_id: revAcc.id, qty: 1, price_unit: 10.33, ...taxSnapshot(tax2, db) },
    ],
  }, { company_id: 1 });
  db = fxInvRes.db;
  const draftInv = read(db, 'account.move', fxInvRes.id);
  const company = read(db, 'res.company', 1);
  const draftBd = documentTaxBreakdown(db, draftInv, draftInv.invoice_line_ids);
  const draftInfo = invoiceCompanyCurrencyTaxes(db, draftInv, company, draftBd);
  assert.equal(
    +(draftInfo.breakdownCompany.reduce((s, r) => s + r.companyAmount, 0)).toFixed(2),
    draftInfo.totalTaxCompany,
    'Draft company tax rows must sum exactly to totalTaxCompany',
  );

  db = postMove(db, fxInvRes.id);
  const postedInv = read(db, 'account.move', fxInvRes.id);
  const postedBd = documentTaxBreakdown(db, postedInv, postedInv.invoice_line_ids);
  const postedInfo = invoiceCompanyCurrencyTaxes(db, postedInv, company, postedBd);
  const bookedTaxTotal = +(postedInv.line_ids ?? [])
    .filter((l) => (l.tax_name || l.tax_id != null) && !l.tax_zero && !l.tax_grid_base && l.display_type !== 'rounding')
    .reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0)
    .toFixed(2);
  assert.equal(postedInfo.totalTaxCompany, bookedTaxTotal, 'Posted company tax summary matches booked tax lines');
  assert.equal(
    +(postedInfo.breakdownCompany.reduce((s, r) => s + r.companyAmount, 0)).toFixed(2),
    postedInfo.totalTaxCompany,
    'Posted company tax rows add up to booked tax total',
  );
  // Both PrintDoc & PDF display the reconciled rows and summary
  const htmlInv = await renderPrintHtml(db, 'account.move', postedInv.id, 'en');
  for (const r of postedInfo.breakdownCompany) {
    assert.ok(htmlInv.includes(r.companyAmount.toFixed(2)));
  }
  const pdfInv = await generateInvoicePdf(db, postedInv, { lang: 'en' });
  const pdfInvText = extractPdfActualTexts(pdfInv);
  assert.ok(pdfInvText.includes(postedInfo.totalTaxCompany.toFixed(2)));

  // 2) Finding 11: Foreign-currency credit note uses refund repartition (60%/40% split = 6.00 + 4.00 FX, not single 10.00 FX)
  const cnRes = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    currency_id: foreignCur.id,
    invoice_currency_rate: 2.0,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [
      { name: 'Refund Line', account_id: revAcc.id, qty: 1, price_unit: 100, ...taxSnapshot(tax1, db) },
    ],
  }, { company_id: 1 });
  db = postMove(cnRes.db, cnRes.id);
  const postedCn = read(db, 'account.move', cnRes.id);
  const cnBd = documentTaxBreakdown(db, postedCn, postedCn.invoice_line_ids);
  assert.deepEqual(cnBd.map((r) => r.amount), [6, 4], 'Credit note documentTaxBreakdown uses refund 60%/40% repartition');
  const cnInfo = invoiceCompanyCurrencyTaxes(db, postedCn, company, cnBd);
  assert.equal(cnInfo.totalTaxCompany, 5, 'Credit note company tax totals 10 / 2 = 5.00');
  assert.deepEqual(cnInfo.breakdownCompany.map((r) => r.companyAmount), [3, 2], 'Credit note company tax uses refund 60%/40% repartition (3.00 + 2.00)');
});

test('INVPRINT1-11 (Findings 5 & 13): credit note ZATCA QR support/EPC guard & dropdown, plus saved draft company switches refresh inherited QR', async () => {
  let db = seed();
  const c2 = createCompany(db, { name: 'Co2 EPC' });
  db = c2.db;
  const c2Id = c2.record?.id ?? search(db, 'res.company').find((c) => c.name === 'Co2 EPC').id;
  const c3 = createCompany(db, { name: 'Co3 Off' });
  db = c3.db;
  const c3Id = c3.record?.id ?? search(db, 'res.company').find((c) => c.name === 'Co3 Off').id;

  db = write(db, 'res.company', 1, { invoice_qr: 'zatca', vat: '300000000000003', company_iban: 'SA0380000000608010167519' });
  db = write(db, 'res.company', c2Id, { invoice_qr: 'epc', company_iban: 'DE89370400440532013000' });
  db = write(db, 'res.company', c3Id, { invoice_qr: null });

  const { partner, saleJournal, revAcc } = findFixtures(db, 1);

  // Finding 5: Credit note inherits company 'zatca', renders ZATCA QR in PDF & PrintDoc, rejects 'epc' in guard & FormView
  const cnRes = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'CN Item', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 0 }],
  }, { company_id: 1 });
  db = cnRes.db;
  assert.equal(read(db, 'account.move', cnRes.id).qr_code_method, 'zatca');

  // FormView on draft credit note omits EPC / SEPA option
  const cnLeaf = { key: 'credit-notes', model: 'account.move', ...creditNoteView };
  await mountComponent(db, React.createElement(FormView, {
    leaf: cnLeaf,
    id: cnRes.id,
    base: '#/accounting/credit-notes',
    params: new URLSearchParams('view=form'),
  }), async ({ host }) => {
    const otherInfoTab = find(host, (n) => n.tagName === 'BUTTON' && reactProps(n)?.role === 'tab' && n.textContent.trim() === 'Other Info');
    assert.ok(otherInfoTab, 'Credit note form renders Other Info tab');
    await act(async () => reactProps(otherInfoTab).onClick());
    const sel = find(host, (n) => n.tagName === 'SELECT' && reactProps(n)?.id === 'f-qr_code_method');
    assert.ok(sel, 'Credit note form renders qr_code_method select');
    const optionValues = (sel.childNodes ?? []).map((o) => reactProps(o)?.value ?? o.value);
    assert.ok(optionValues.includes('zatca'));
    assert.ok(!optionValues.includes('epc'), 'Credit note dropdown must not offer EPC payment QR');
  });

  // Guard rejects epc on out_refund via diffDb + applyDiff
  assert.throws(() => {
    const forged = structuredClone(db);
    forged.records['account.move'].find((r) => r.id === cnRes.id).qr_code_method = 'epc';
    applyDiff(db, diffDb(db, forged), { user: read(db, 'res.users', 1) });
  }, /only valid on customer invoices/);

  db = postMove(db, cnRes.id);
  const postedCn = read(db, 'account.move', cnRes.id);
  const cnQrPayload = invoiceQrPayload(invoiceQrSettingsForCompany(db, read(db, 'res.company', 1), postedCn), read(db, 'res.company', 1), postedCn, 'USD', db);
  assert.ok(cnQrPayload, 'Posted credit note generates ZATCA QR payload');
  const cnPdf = await generateInvoicePdf(db, postedCn, { lang: 'en' });
  assert.ok(extractPdfActualTexts(cnPdf).includes('ZATCA') || extractPdfActualTexts(cnPdf).includes('Scan to verify'));
  const cnHtml = await renderPrintHtml(db, 'account.move', postedCn.id, 'en');
  assert.ok(cnHtml.includes('paper-qr') && cnHtml.includes('Scan to verify this invoice'));

  // Finding 13: Saved draft invoice moving between companies refreshes inherited QR, preserves explicit choices & explicit off
  const inheritedDraft = createOutInvoice(db, { companyId: 1 });
  db = inheritedDraft.db;
  assert.equal(inheritedDraft.record.qr_code_method, 'zatca');

  // 1) Programmatic/server write moving saved draft C1(zatca) -> C2(epc) -> C3(null) -> C1(zatca)
  let moved = write(db, 'account.move', inheritedDraft.id, { company_id: c2Id });
  assert.equal(read(moved, 'account.move', inheritedDraft.id).qr_code_method, 'epc');
  moved = write(moved, 'account.move', inheritedDraft.id, { company_id: c3Id });
  assert.equal(read(moved, 'account.move', inheritedDraft.id).qr_code_method, null);
  moved = write(moved, 'account.move', inheritedDraft.id, { company_id: 1 });
  assert.equal(read(moved, 'account.move', inheritedDraft.id).qr_code_method, 'zatca');

  // 2) Form onchange moving a saved draft preserves explicit override and explicit off
  const explicitOn = createOutInvoice(db, { companyId: 1, qrCodeMethod: 'epc' });
  const explicitOff = createOutInvoice(explicitOn.db, { companyId: 1, qrCodeMethod: null });
  db = explicitOff.db;
  const switchedOn = write(db, 'account.move', explicitOn.id, { company_id: c3Id });
  assert.equal(read(switchedOn, 'account.move', explicitOn.id).qr_code_method, 'epc', 'Explicit override preserved on company change');
  const switchedOff = write(db, 'account.move', explicitOff.id, { company_id: c2Id });
  assert.equal(read(switchedOff, 'account.move', explicitOff.id).qr_code_method, null, 'Explicit off preserved on company change');

  // FormView changeFormValue on saved draft
  const savedRec = read(db, 'account.move', inheritedDraft.id);
  const editedSet = new Set();
  const formChg = changeFormValue('account.move', savedRec, {}, 'company_id', c2Id, db, undefined, editedSet);
  assert.equal(formChg.qr_code_method, 'epc');

  // Saved draft credit note moving from C2 (epc -> ineligible, so null) to C1 (zatca) picks up zatca
  const cnC2 = create(db, 'account.move', {
    move_type: 'out_refund',
    company_id: c2Id,
    partner_id: partner.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'CN C2', account_id: revAcc.id, qty: 1, price_unit: 50, tax: 0 }],
  }, { company_id: c2Id });
  assert.equal(read(cnC2.db, 'account.move', cnC2.id).qr_code_method, undefined);
  const cnMovedToC1 = write(cnC2.db, 'account.move', cnC2.id, { company_id: 1 });
  assert.equal(read(cnMovedToC1, 'account.move', cnC2.id).qr_code_method, 'zatca');
});

test('INVPRINT1-12 (Findings 6, 7, 8, 9, 10): 2-3 MiB archival, concurrent sends keep first version, renumbering discards PDF, filename sanitization, batch downloads', async () => {
  const smtp = fakeSmtp();
  const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:');
  const blobs = openBlobs(sql);
  const cfg = { host: '127.0.0.1', port, secure: false, user: 'mailer@example.com', pass: 'secret', from: 'mailer@example.com' };

  try {
    let db = seed();
    const { partner } = findFixtures(db, 1);
    db = write(db, 'res.partner', partner.id, { email: 'batch@example.com' });
    db = write(db, 'res.company', 1, { invoice_qr: 'zatca', vat: '300000000000003' });

    // Finding 6: PDF > 2 MiB and < 3 MiB (2.4 MiB) is archived in blobs and passes applyDiff
    const invLargeRes = createOutInvoice(db, { companyId: 1 });
    db = postMove(invLargeRes.db, invLargeRes.id);
    const largePdfBytes = Buffer.concat([
      Buffer.from('%PDF-1.4\n%', 'latin1'),
      Buffer.alloc(2.4 * 1024 * 1024, 65),
      Buffer.from('\n%%EOF\n', 'latin1'),
    ]);
    const wizLarge = sendMovesWizard(db, read(db, 'account.move', invLargeRes.id));
    const runLarge = runSendMoves(db, read(db, 'account.move', invLargeRes.id), { ...wizardDefaults(wizLarge), download: false });
    const sentLarge = await sendDocument(cfg, runLarge.db, { name: 'Admin', isAdmin: true }, {
      model: 'account.move',
      id: invLargeRes.id,
      send: runLarge.emailPayloads[invLargeRes.id],
    }, { blobs, writeOptions: { company_id: 1 }, generatePdf: async () => largePdfBytes });
    assert.equal(sentLarge.status, 200);
    db = sentLarge.db;
    const storedLarge = read(db, 'account.move', invLargeRes.id).invoice_pdf_report_file;
    assert.ok(storedLarge && storedLarge.blob && storedLarge.size === largePdfBytes.length);
    assert.equal(Buffer.compare(Buffer.from(blobs.get(storedLarge.blob).data), largePdfBytes), 0);

    // Finding 7: Concurrent first sends with different report choices keep the first version and deliver identical bytes
    const invConcRes = createOutInvoice(db, { companyId: 1 });
    db = postMove(invConcRes.db, invConcRes.id);
    let liveDb = db;
    const adminUser = { ...read(db, 'res.users', 1), name: 'Admin', isAdmin: true };
    const runConc1 = runSendMoves(liveDb, read(liveDb, 'account.move', invConcRes.id), {
      ...wizardDefaults(sendMovesWizard(liveDb, read(liveDb, 'account.move', invConcRes.id))),
      pdf_report_id: 'invoices',
      download: false,
    });
    const runConc2 = runSendMoves(liveDb, read(liveDb, 'account.move', invConcRes.id), {
      ...wizardDefaults(sendMovesWizard(liveDb, read(liveDb, 'account.move', invConcRes.id))),
      pdf_report_id: 'invoices_without_payment',
      download: false,
    });
    const seenBeforeConc = smtp.seen.length;
    const lockedSend = (payload) => withDocumentSendLock('account.move', invConcRes.id, async () => {
      const snap = liveDb;
      const out = await sendDocument(cfg, snap, adminUser, {
        model: 'account.move',
        id: invConcRes.id,
        send: payload,
      }, { blobs, writeOptions: { isAdmin: true, author: 'Admin' } });
      assert.equal(out.status, 200);
      liveDb = recordSent(liveDb, snap, out.db, { isAdmin: true, author: 'Admin' }, { document: { model: 'account.move', id: invConcRes.id } }).db;
      return out;
    });
    await Promise.all([
      lockedSend(runConc1.emailPayloads[invConcRes.id]),
      lockedSend(runConc2.emailPayloads[invConcRes.id]),
    ]);
    db = liveDb;
    const concPdf1 = extractSmtpAttachments(smtp.seen[seenBeforeConc]).find((a) => a.filename.endsWith('.pdf'));
    const concPdf2 = extractSmtpAttachments(smtp.seen[seenBeforeConc + 1]).find((a) => a.filename.endsWith('.pdf'));
    assert.equal(Buffer.compare(concPdf1.content, concPdf2.content), 0, 'Concurrent sends must deliver the exact first-issued PDF');
    assert.ok(extractPdfActualTexts(concPdf1.content).includes('Scan to verify'), 'First send (with QR) won');

    // Finding 8: Renumbering discards stored PDF; sync applyDiff allows clearing on renumber and rejects keeping stale PDF
    const beforeRenumber = read(db, 'account.move', invConcRes.id);
    assert.ok(beforeRenumber.invoice_pdf_report_file);
    assert.throws(() => {
      const stale = structuredClone(db);
      stale.records['account.move'].find((r) => r.id === invConcRes.id).name = 'INV/2026/99990';
      applyDiff(db, diffDb(db, stale), { user: adminUser, isAdmin: true });
    }, /Renumbering a posted invoice must discard its stored invoice PDF/);

    const reseq = resequenceMoves(db, [invConcRes.id], { first_name: 'INV/2026/99991', ordering: 'keep' }, adminUser);
    const syncedReseq = applyDiff(db, diffDb(db, reseq.db), { user: adminUser, isAdmin: true });
    assert.equal(read(syncedReseq, 'account.move', invConcRes.id).name, 'INV/2026/99991');
    assert.equal(read(syncedReseq, 'account.move', invConcRes.id).invoice_pdf_report_file, null);
    db = syncedReseq;

    // Finding 9: Consecutive dots and long invoice names sanitize safely and retain .pdf extension
    assert.equal(safeInvoicePdfFilename('INV..2026..0001'), 'INV.2026.0001.pdf');
    const longSanitized = safeInvoicePdfFilename(`INV-${'X'.repeat(240)}`, 7);
    assert.ok(longSanitized.endsWith('.pdf') && longSanitized.length <= 200);

    const dotInvRes = createOutInvoice(db, { companyId: 1 });
    let dotDb = write(dotInvRes.db, 'account.move', dotInvRes.id, { name: 'INV..2026..0009' });
    dotDb = postMove(dotDb, dotInvRes.id);
    const dotMove = write(dotDb, 'account.move', dotInvRes.id, {}); // keep posted
    const wizDot = sendMovesWizard(dotMove, read(dotMove, 'account.move', dotInvRes.id));
    const runDot = runSendMoves(dotMove, read(dotMove, 'account.move', dotInvRes.id), { ...wizardDefaults(wizDot), download: false });
    const sentDot = await sendDocument(cfg, runDot.db, adminUser, {
      model: 'account.move',
      id: dotInvRes.id,
      send: {
        ...runDot.emailPayloads[dotInvRes.id],
        attachments: [{ id: 'pdf', kind: 'invoice_pdf', name: 'INV..2026..0009', type: 'application/pdf', pdf_report_id: 'invoices' }],
      },
    }, { blobs, writeOptions: { isAdmin: true, author: 'Admin' } });
    assert.equal(sentDot.status, 200);
    assert.ok(!read(sentDot.db, 'account.move', dotInvRes.id).invoice_pdf_report_file.name.includes('..'));
    db = sentDot.db;

    // Finding 10: Batch download with BOTH stored-PDF and unstored invoices returns stored downloads + print route only for unstored
    const unstoredRes = createOutInvoice(db, { companyId: 1 });
    db = postMove(unstoredRes.db, unstoredRes.id);
    const storedMoves = [read(db, 'account.move', invLargeRes.id), read(db, 'account.move', dotInvRes.id)];
    const unstoredMove = read(db, 'account.move', unstoredRes.id);

    const mixedBatch = downloadMoves(db, [storedMoves[0].id, unstoredMove.id]);
    assert.equal(mixedBatch.download.blob, storedMoves[0].invoice_pdf_report_file.blob);
    assert.equal(mixedBatch.go, `#/print/account.move/${unstoredMove.id}`);

    const allStoredBatch = downloadMoves(db, [storedMoves[0].id, storedMoves[1].id]);
    assert.equal(allStoredBatch.downloads.length, 2);
    assert.equal(allStoredBatch.go, undefined);

    const sendBatchDown = runSendMoves(db, [storedMoves[0].id, unstoredMove.id], { email: false, download: true });
    assert.equal(sendBatchDown.download.blob, storedMoves[0].invoice_pdf_report_file.blob);
    assert.equal(sendBatchDown.go, `#/print/account.move/${unstoredMove.id}`);

    const batchPrintHtml = await renderPrintHtml(db, 'account.move', `${storedMoves[0].id},${unstoredMove.id}`, 'en');
    assert.ok(batchPrintHtml.includes(`/api/blob/${storedMoves[0].invoice_pdf_report_file.blob}`));
  } finally {
    sql.close();
    await smtp.close();
  }
});

test('INVPRINT1-13 (Finding 12): collapsed section and subsection subtotals use currency precision and company rounding method in both PrintDoc and PDF', async () => {
  let db = seed();
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  // Three fractional lines (qty=1, price_unit=10.005 each -> 10.01 each rounded per line = 30.03 untaxed)
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line' });
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_line_ids: [
      { display_type: 'line_section', name: 'Fractional Section', collapse_composition: true, collapse_prices: false },
      { display_type: 'line_subsection', name: 'Fractional Sub', collapse_composition: false, collapse_prices: false },
      { name: 'Frac 1', account_id: revAcc.id, qty: 1, price_unit: 10.005, tax: 0 },
      { name: 'Frac 2', account_id: revAcc.id, qty: 1, price_unit: 10.005, tax: 0 },
      { name: 'Frac 3', account_id: revAcc.id, qty: 1, price_unit: 10.005, tax: 0 },
    ],
  }, { company_id: 1 });
  db = postMove(invRes.db, invRes.id);
  const inv = read(db, 'account.move', invRes.id);
  assert.equal(inv.amount_untaxed, 30.03);

  const prepared = preparePrintInvoiceLines(inv.invoice_line_ids, { db, move: inv });
  const sec = prepared.find((item) => item.line.name === 'Fractional Section');
  const sub = prepared.find((item) => item.line.name === 'Fractional Sub');
  assert.equal(sec.subtotalAmount, 30.03, 'Section subtotal matches per-line rounded untaxed total');
  assert.equal(sub.subtotalAmount, 30.03, 'Subsection subtotal matches per-line rounded untaxed total');

  const html = await renderPrintHtml(db, 'account.move', inv.id, 'en');
  assert.ok(html.includes('30.03'), 'PrintDoc renders rounded section subtotal 30.03');
  const pdf = await generateInvoicePdf(db, inv, { lang: 'en' });
  assert.ok(extractPdfActualTexts(pdf).includes('30.03'), 'PDF renders rounded section subtotal 30.03');
});

const blobCount = (sql) => sql.prepare('SELECT COUNT(*) AS n FROM blobs').get().n;
const FAKE_PDF = Buffer.from('%PDF-1.4\nstaged invoice\n%%EOF\n', 'latin1');
const ADMIN_OPTS = { isAdmin: true, author: 'Admin' };

/** A posted invoice ready to send, with the send payload that asks for a generated PDF. */
function postedInvoiceToSend(db, partnerEmail = 'staged@example.com') {
  const { partner } = findFixtures(db, 1);
  let next = write(db, 'res.partner', partner.id, { email: partnerEmail });
  const res = createOutInvoice(next, { companyId: 1 });
  next = postMove(res.db, res.id);
  const run = runSendMoves(next, read(next, 'account.move', res.id), { ...wizardDefaults(sendMovesWizard(next, read(next, 'account.move', res.id))), download: false });
  return { db: run.db, id: res.id, send: run.emailPayloads[res.id] };
}

test('INVPRINT1-14 (Qodo 2): a generated PDF reaches the blobs table only with the commit that keeps it, never on SMTP failure or a stale send', async () => {
  const smtp = fakeSmtp();
  const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:');
  const blobs = openBlobs(sql);
  const cfg = { host: '127.0.0.1', port, secure: false, user: 'mailer@example.com', pass: 'secret', from: 'mailer@example.com' };
  const deadCfg = { ...cfg, port: 1 };
  const generatePdf = async () => FAKE_PDF;
  try {
    const { db, id, send } = postedInvoiceToSend(seed());
    const opts = { blobs, writeOptions: ADMIN_OPTS, generatePdf };
    const document = { model: 'account.move', id };

    // SMTP failure (retried): nothing was written, so retries cannot pile up orphan blobs.
    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => sendDocumentRaw(deadCfg, db, { name: 'Admin', isAdmin: true }, { model: 'account.move', id, send }, opts));
    }
    assert.equal(blobCount(sql), 0, 'failed sends leave no blob rows');

    // Delivered: the bytes are staged in memory, not yet stored.
    const out = await sendDocumentRaw(cfg, db, { name: 'Admin', isAdmin: true }, { model: 'account.move', id, send }, opts);
    assert.equal(out.status, 200);
    assert.equal(blobCount(sql), 0, 'sendDocument alone stores nothing');
    assert.equal(out.pendingBlob.id, read(out.db, 'account.move', id).invoice_pdf_report_file.blob);
    assert.ok(Buffer.compare(out.pendingBlob.bytes, FAKE_PDF) === 0);

    // Notes-only reconciliation (the invoice was reset meanwhile) drops the reference, so no blob may be written.
    const reset = resetMove(db, id).db;
    const reconciled = recordSent(reset, db, out.db, ADMIN_OPTS, { document, pendingBlob: out.pendingBlob });
    assert.equal(reconciled.keptBlob, undefined);
    assert.ok(!read(reconciled.db, 'account.move', id).invoice_pdf_report_file);

    // Normal commit: the stored result keeps the reference, and only then does the caller write the bytes with it.
    const kept = recordSent(db, db, out.db, ADMIN_OPTS, { document, pendingBlob: out.pendingBlob });
    assert.equal(kept.keptBlob.id, out.pendingBlob.id);
    blobs.put(kept.keptBlob.type, kept.keptBlob.bytes, kept.keptBlob.id);
    assert.equal(blobCount(sql), 1);
    assert.ok(Buffer.compare(Buffer.from(blobs.get(read(kept.db, 'account.move', id).invoice_pdf_report_file.blob).data), FAKE_PDF) === 0);
  } finally {
    sql.close();
    await smtp.close();
  }
});

test('INVPRINT1-15 (Qodo 3): the document send lock map empties after success, failure, unknown IDs and queued waiters', async () => {
  const base = documentSendLockCount();
  await withDocumentSendLock('account.move', 910001, async () => 'ok');
  await assert.rejects(() => withDocumentSendLock('account.move', 910002, async () => { throw new Error('boom'); }), /boom/);
  for (const missing of [910003, 910004, 910005]) await withDocumentSendLock('account.move', missing, async () => null);
  assert.equal(documentSendLockCount(), base, 'finished sends leave no entry behind');

  // Three queued waiters for one document: an earlier waiter finishing must not delete the newer queue tail.
  const order = [];
  const gates = [];
  const waiter = (name) => withDocumentSendLock('account.move', 910006, async () => {
    order.push(`${name}:start`);
    await new Promise((resolve) => gates.push(resolve));
    order.push(`${name}:end`);
    if (name === 'b') throw new Error('b failed');
  });
  const a = waiter('a');
  const b = waiter('b').catch((e) => e.message);
  const c = waiter('c');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['a:start']);
  gates.shift()();
  await a;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(documentSendLockCount(), base + 1, 'an earlier waiter leaves the later queue entry in place');
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start']);
  gates.shift()();
  assert.equal(await b, 'b failed');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(documentSendLockCount(), base + 1, 'the last waiter still holds the entry');
  gates.shift()();
  await c;
  assert.deepEqual(order, ['a:start', 'a:end', 'b:start', 'b:end', 'c:start', 'c:end']);
  assert.equal(documentSendLockCount(), base, 'the last waiter cleans up after success and failure');
});

test('INVPRINT1-16 (Qodo 4): an in-flight send cannot attach its PDF to a resequenced or edited-and-reposted invoice', async () => {
  const smtp = fakeSmtp();
  const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:');
  const blobs = openBlobs(sql);
  const cfg = { host: '127.0.0.1', port, secure: false, user: 'mailer@example.com', pass: 'secret', from: 'mailer@example.com' };
  const adminUser = { name: 'Admin', isAdmin: true };
  try {
    const { db, id, send } = postedInvoiceToSend(seed());
    const document = { model: 'account.move', id };
    const deliver = () => sendDocumentRaw(cfg, db, adminUser, { model: 'account.move', id, send }, { blobs, writeOptions: ADMIN_OPTS, generatePdf: async () => FAKE_PDF });
    const settle = (current, out) => recordSent(current, db, out.db, ADMIN_OPTS, { document, pendingBlob: out.pendingBlob });

    // Resequenced while SMTP was pending (sync-style, through applyDiff).
    let out = await deliver();
    const resequenced = applyDiff(db, diffDb(db, resequenceMoves(db, [id], { first_name: 'INV/2026/88001', ordering: 'keep' }, adminUser).db), { user: adminUser, isAdmin: true });
    let result = settle(resequenced, out);
    assert.equal(result.keptBlob, undefined);
    assert.ok(!read(result.db, 'account.move', id).invoice_pdf_report_file, 'obsolete bytes are not archived on the renumbered invoice');
    assert.equal(read(result.db, 'account.move', id).name, 'INV/2026/88001');
    assert.ok(result.db.messages.some((m) => m.res_id === id && /Sent by email to/.test(m.body)), 'the delivered email is still noted');
    assert.match(result.notice, /PDF was not stored/);

    // Reset, edited and reposted while SMTP was pending: same number, different content.
    out = await deliver();
    const reset = resetMove(db, id).db;
    const line = read(reset, 'account.move', id).invoice_line_ids.map((l, i) => (i === 0 ? { ...l, price_unit: Number(l.price_unit) + 1 } : l));
    const reposted = postMove(write(reset, 'account.move', id, { invoice_line_ids: line }), id);
    assert.equal(read(reposted, 'account.move', id).name, read(db, 'account.move', id).name);
    result = settle(reposted, out);
    assert.equal(result.keptBlob, undefined);
    assert.ok(!read(result.db, 'account.move', id).invoice_pdf_report_file);
    assert.match(result.notice, /PDF was not stored/);

    // Unchanged invoice: the PDF is archived as before.
    out = await deliver();
    result = settle(db, out);
    assert.equal(result.keptBlob.id, out.pendingBlob.id);
    assert.equal(result.notice, undefined);
  } finally {
    sql.close();
    await smtp.close();
  }
});

function foreignFixtures(db) {
  const c1 = read(db, 'res.company', 1);
  const compCur = read(db, 'res.currency', c1.currency_id);
  const foreignCur = search(db, 'res.currency').find((c) => c.id !== compCur.id && c.id !== db.settings?.base_currency_id && c.active !== false);
  return { compCur, foreignCur, ...findFixtures(db, 1) };
}

test('INVPRINT1-17 (Qodo 5): a posted foreign invoice with two plain percentage taxes prints each rate its own company-currency amount', () => {
  let db = write(seed(), 'res.company', 1, { display_invoice_tax_company_currency: true });
  const { foreignCur, partner, saleJournal, revAcc } = foreignFixtures(db);
  // 100 at 10% and 100 at 5% in the document currency, booked at 2 document units per company unit.
  const created = create(db, 'account.move', {
    move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id,
    invoice_currency_rate: 2, invoice_date: '2026-06-15', accounting_date: '2026-06-15',
    invoice_line_ids: [
      { name: 'Ten', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 10 },
      { name: 'Five', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 5 },
    ],
  }, { company_id: 1 });
  db = postMove(created.db, created.id);
  const move = read(db, 'account.move', created.id);
  const breakdown = documentTaxBreakdown(db, move, move.invoice_line_ids);
  const info = invoiceCompanyCurrencyTaxes(db, move, read(db, 'res.company', 1), breakdown);
  assert.equal(info.breakdownCompany.length, 2);
  const byAmount = Object.fromEntries(info.breakdownCompany.map((r) => [Number(r.amount).toFixed(2), r.companyAmount]));
  assert.deepEqual(byAmount, { '10.00': 5, '5.00': 2.5 }, 'each document-currency tax row shows its own company-currency amount');
  assert.equal(info.totalTaxCompany, 7.5);
});

test('INVPRINT1-18 (Qodo 6): a draft prints the company-currency tax that posting books when a tax splits over two accounts on a rounding boundary', () => {
  let db = write(seed(), 'res.company', 1, { display_invoice_tax_company_currency: true });
  const { foreignCur, partner, saleJournal, revAcc } = foreignFixtures(db);
  const liabilities = search(db, 'account.account').filter((a) => a.account_type === 'liability_current' && accountInCompany(a, 1));
  assert.ok(liabilities.length >= 2, 'seed has two tax liability accounts');
  const split = create(db, 'account.tax', {
    name: 'Split 20%', amount: 20, type_tax_use: 'sale', company_id: 1,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 50, account_id: liabilities[0].id },
      { repartition_type: 'tax', factor_percent: 50, account_id: liabilities[1].id },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 50, account_id: liabilities[0].id },
      { repartition_type: 'tax', factor_percent: 50, account_id: liabilities[1].id },
    ],
  });
  db = split.db;
  // 0.10 at 20% is a 0.02 tax (0.01 per account); at 2 document units per company unit each half is exactly 0.005.
  const created = create(db, 'account.move', {
    move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id,
    invoice_currency_rate: 2, invoice_date: '2026-06-15', accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Tiny', account_id: revAcc.id, qty: 1, price_unit: 0.1, ...taxSnapshot(read(db, 'account.tax', split.id), db) }],
  }, { company_id: 1 });
  const company = read(created.db, 'res.company', 1);
  const printed = (d) => {
    const m = read(d, 'account.move', created.id);
    return invoiceCompanyCurrencyTaxes(d, m, company, documentTaxBreakdown(d, m, m.invoice_line_ids));
  };
  const draft = printed(created.db);
  const posted = postMove(created.db, created.id);
  const booked = read(posted, 'account.move', created.id).line_ids
    .filter((l) => l.tax_name && !l.tax_zero && !l.tax_grid_base)
    .reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
  assert.equal(+booked.toFixed(2), 0.02, 'posting books each 0.005 half at 0.01');
  assert.equal(draft.totalTaxCompany, +booked.toFixed(2), 'the draft prints what posting books, not 0.01');
  assert.equal(printed(posted).totalTaxCompany, draft.totalTaxCompany, 'printing does not change on posting');
  assert.equal(draft.breakdownCompany.length, 1, 'both accounts are shown as one tax row');
  assert.equal(draft.breakdownCompany[0].companyAmount, 0.02);

  // Incomplete draft configuration (plain tax with no company default tax account) falls back cleanly instead of throwing.
  const incompleteDb = write(created.db, 'res.company', 1, { account_sale_tax_id: null });
  const incompleteInv = create(incompleteDb, 'account.move', {
    move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id,
    invoice_currency_rate: 2, invoice_date: '2026-06-15', accounting_date: '2026-06-15',
    invoice_line_ids: [{ name: 'Plain', account_id: revAcc.id, qty: 1, price_unit: 100, tax: 10 }],
  }, { company_id: 1 });
  const incompleteMove = read(incompleteInv.db, 'account.move', incompleteInv.id);
  const incompletePrinted = invoiceCompanyCurrencyTaxes(incompleteInv.db, incompleteMove, read(incompleteInv.db, 'res.company', 1), documentTaxBreakdown(incompleteInv.db, incompleteMove, incompleteMove.invoice_line_ids));
  assert.equal(incompletePrinted.totalTaxCompany, 5, 'incomplete draft falls back to plain per-tax conversion');
});

test('INVPRINT1-19 (Qodo 7): payment registration or company/bank IBAN change while first send is in flight prevents archiving stale PDF and QR', async () => {
  const smtp = fakeSmtp();
  const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:');
  const blobs = openBlobs(sql);
  const cfg = { host: '127.0.0.1', port, secure: false, user: 'mailer@example.com', pass: 'secret', from: 'mailer@example.com' };
  const adminUser = { name: 'Admin', isAdmin: true };
  try {
    let db = seed();
    const eurCur = search(db, 'res.currency').find((c) => c.name === 'EUR');
    assert.ok(eurCur, 'seed has EUR currency');
    db = upsertCurrencyRate(db, eurCur.id, { date: '2026-06-01', rate: 0.9 });
    const { partner, revAcc } = findFixtures(db, 1);
    db = write(db, 'res.partner', partner.id, { email: 'epc-qr@example.com' });
    db = write(db, 'res.company', 1, { invoice_qr: 'epc', company_iban: 'DE89370400440532013000' });

    const createPostedEur = (baseDb, amount = 100, partnerBankId = null) => {
      const invRes = createOutInvoice(baseDb, {
        companyId: 1,
        currencyId: eurCur.id,
        lines: [{ name: 'EPC Item', account_id: revAcc.id, qty: 1, price_unit: amount, tax: 0 }],
      });
      let next = partnerBankId ? write(invRes.db, 'account.move', invRes.id, { partner_bank_id: partnerBankId }) : invRes.db;
      next = postMove(next, invRes.id);
      const move = read(next, 'account.move', invRes.id);
      const run = runSendMoves(next, move, {
        ...wizardDefaults(sendMovesWizard(next, move)),
        pdf_report_id: 'invoices',
        download: false,
      });
      return { db: run.db, id: invRes.id, send: run.emailPayloads[invRes.id] };
    };

    // 1) Partial payment registered while first send is in flight: stale check rejects archiving, keeps note & payment, and resend uses updated amount due.
    const s1 = createPostedEur(db, 100);
    const out1 = await sendDocumentRaw(cfg, s1.db, adminUser, { model: 'account.move', id: s1.id, send: s1.send }, { blobs, writeOptions: ADMIN_OPTS });
    assert.equal(out1.status, 200);
    assert.ok(out1.pendingBlob);
    assert.ok(extractPdfActualTexts(out1.pendingBlob.bytes).includes('100.00'));

    const paidDb = payMove(s1.db, s1.id, 40, '2026-06-16');
    const res1 = recordSent(paidDb, s1.db, out1.db, ADMIN_OPTS, { document: { model: 'account.move', id: s1.id }, pendingBlob: out1.pendingBlob });
    assert.equal(res1.keptBlob, undefined, 'obsolete PDF with pre-payment QR amount must not be staged for storage');
    assert.ok(!read(res1.db, 'account.move', s1.id).invoice_pdf_report_file, 'paid invoice must not keep stale PDF');
    assert.equal(read(res1.db, 'account.move', s1.id).amount_residual, 60);
    assert.ok(res1.db.messages.some((m) => m.res_id === s1.id && /Sent by email to/.test(m.body)), 'sent note is preserved');
    assert.match(res1.notice, /PDF was not stored/);
    const arNotice = translate(res1.notice, 'ar');
    assert.notEqual(arNotice, res1.notice);
    assert.match(arNotice, /[\u0600-\u06FF]/, 'stale-PDF notice has an Arabic translation');

    // Subsequent resend generates and archives a fresh PDF reflecting 60.00 EUR due.
    const resend1 = await sendDocument(cfg, res1.db, adminUser, {
      model: 'account.move',
      id: s1.id,
      send: { ...s1.send, attachments: [{ id: 'pdf', kind: 'invoice_pdf', name: read(res1.db, 'account.move', s1.id).name, type: 'application/pdf', pdf_report_id: 'invoices' }] },
    }, { blobs, writeOptions: ADMIN_OPTS });
    assert.equal(resend1.status, 200);
    const archived1 = read(resend1.db, 'account.move', s1.id).invoice_pdf_report_file;
    assert.ok(archived1?.blob);
    const freshPdfText = extractPdfActualTexts(Buffer.from(blobs.get(archived1.blob).data));
    assert.ok(freshPdfText.includes('60.00'), 'resend generates fresh PDF with remaining 60.00 amount due');
    const qr60 = invoiceQrPayload(invoiceQrSettingsForCompany(resend1.db, read(resend1.db, 'res.company', 1), read(resend1.db, 'account.move', s1.id)), read(resend1.db, 'res.company', 1), read(resend1.db, 'account.move', s1.id), 'EUR', resend1.db);
    assert.ok(qr60.includes('EUR60.00'));

    // 2) Full payment while first send is in flight removes EPC QR applicability: must not archive QR PDF.
    const sFull = createPostedEur(db, 80);
    const outFull = await sendDocumentRaw(cfg, sFull.db, adminUser, { model: 'account.move', id: sFull.id, send: sFull.send }, { blobs, writeOptions: ADMIN_OPTS });
    const fullPaidDb = payMove(sFull.db, sFull.id, 80, '2026-06-16');
    const resFull = recordSent(fullPaidDb, sFull.db, outFull.db, ADMIN_OPTS, { document: { model: 'account.move', id: sFull.id }, pendingBlob: outFull.pendingBlob });
    assert.equal(resFull.keptBlob, undefined);
    assert.ok(!read(resFull.db, 'account.move', sFull.id).invoice_pdf_report_file);
    assert.match(resFull.notice, /PDF was not stored/);

    // 3) Company IBAN change while first send is in flight: must not archive PDF with old payment destination.
    const s2 = createPostedEur(db, 120);
    const out2 = await sendDocumentRaw(cfg, s2.db, adminUser, { model: 'account.move', id: s2.id, send: s2.send }, { blobs, writeOptions: ADMIN_OPTS });
    const newIban = 'FR7630006000011234567890189';
    const ibanChangedDb = write(s2.db, 'res.company', 1, { company_iban: newIban });
    const res2 = recordSent(ibanChangedDb, s2.db, out2.db, ADMIN_OPTS, { document: { model: 'account.move', id: s2.id }, pendingBlob: out2.pendingBlob });
    assert.equal(res2.keptBlob, undefined, 'obsolete PDF with old company IBAN must not be stored');
    assert.ok(!read(res2.db, 'account.move', s2.id).invoice_pdf_report_file);
    assert.ok(res2.db.messages.some((m) => m.res_id === s2.id && /Sent by email to/.test(m.body)));
    assert.match(res2.notice, /PDF was not stored/);
    const qrNewIban = invoiceQrPayload(invoiceQrSettingsForCompany(res2.db, read(res2.db, 'res.company', 1), read(res2.db, 'account.move', s2.id)), read(res2.db, 'res.company', 1), read(res2.db, 'account.move', s2.id), 'EUR', res2.db);
    assert.ok(qrNewIban.includes(newIban));

    // 4) Linked res.partner.bank account_number change while first send is in flight: must not archive stale PDF.
    const comp1 = read(db, 'res.company', 1);
    const bankAcc = create(db, 'res.partner.bank', {
      partner_id: comp1.partner_id,
      company_id: 1,
      account_number: 'DE89370400440532013000',
      bank_bic: 'COBADEFFXXX',
    });
    const s3 = createPostedEur(bankAcc.db, 90, bankAcc.id);
    const out3 = await sendDocumentRaw(cfg, s3.db, adminUser, { model: 'account.move', id: s3.id, send: s3.send }, { blobs, writeOptions: ADMIN_OPTS });
    const bankChangedDb = write(s3.db, 'res.partner.bank', bankAcc.id, { account_number: 'NL91ABNA0417164300' });
    const res3 = recordSent(bankChangedDb, s3.db, out3.db, ADMIN_OPTS, { document: { model: 'account.move', id: s3.id }, pendingBlob: out3.pendingBlob });
    assert.equal(res3.keptBlob, undefined, 'obsolete PDF with old bank account IBAN must not be stored');
    assert.ok(!read(res3.db, 'account.move', s3.id).invoice_pdf_report_file);
    assert.match(res3.notice, /PDF was not stored/);

    // 5) Without-payment report ignores IBAN-only change (no QR rendered), but still rejects payment change (Amount Due printed).
    const sNoPay = createPostedEur(db, 75);
    const noPaySend = {
      ...sNoPay.send,
      pdf_report_id: 'invoices_without_payment',
      attachments: sNoPay.send.attachments.map((a) => (a.kind === 'invoice_pdf' ? { ...a, pdf_report_id: 'invoices_without_payment' } : a)),
    };
    const outNoPay = await sendDocumentRaw(cfg, sNoPay.db, adminUser, { model: 'account.move', id: sNoPay.id, send: noPaySend }, { blobs, writeOptions: ADMIN_OPTS });
    const ibanOnlyNoPay = write(sNoPay.db, 'res.company', 1, { company_iban: newIban });
    const resNoPayIban = recordSent(ibanOnlyNoPay, sNoPay.db, outNoPay.db, ADMIN_OPTS, { document: { model: 'account.move', id: sNoPay.id, send: noPaySend }, pendingBlob: outNoPay.pendingBlob });
    assert.equal(resNoPayIban.keptBlob.id, outNoPay.pendingBlob.id, 'invoices_without_payment does not render QR so IBAN change does not invalidate it');
    const paidNoPay = payMove(sNoPay.db, sNoPay.id, 25, '2026-06-16');
    const resNoPayPaid = recordSent(paidNoPay, sNoPay.db, outNoPay.db, ADMIN_OPTS, { document: { model: 'account.move', id: sNoPay.id, send: noPaySend }, pendingBlob: outNoPay.pendingBlob });
    assert.equal(resNoPayPaid.keptBlob, undefined, 'invoices_without_payment still rejects payment change because Amount Due is printed');

    // 6) Company-scoped check: an unrelated company's IBAN edit does not invalidate Company 1's send.
    const c2 = createCompany(s2.db, { name: 'Other Co' });
    const c2Id = c2.record?.id ?? search(c2.db, 'res.company').find((c) => c.name === 'Other Co').id;
    const scope = new Set([1]);
    const scopedSnap = { ...c2.db, records: restrictRecords(c2.db, scope).records };
    const outScoped = await sendDocumentRaw(cfg, scopedSnap, adminUser, { model: 'account.move', id: s2.id, send: s2.send }, { blobs, writeOptions: { ...ADMIN_OPTS, companies: scope } });
    const c2Edited = write(c2.db, 'res.company', c2Id, { company_iban: 'ES9121000418450200051332' });
    const resScoped = recordSent(c2Edited, scopedSnap, outScoped.db, { ...ADMIN_OPTS, companies: scope }, { document: { model: 'account.move', id: s2.id }, pendingBlob: outScoped.pendingBlob });
    assert.equal(resScoped.keptBlob.id, outScoped.pendingBlob.id);
    assert.equal(resScoped.notice, undefined);
  } finally {
    sql.close();
    await smtp.close();
  }
});

test('INVPRINT1-20 (Qodo 8): biggest_tax cash rounding aligns document and company tax columns when largest displayed tax is split over two accounts', async () => {
  let db = write(seed(), 'res.company', 1, {
    display_invoice_tax_company_currency: true,
    invoice_cash_rounding_enabled: true,
  });
  const { foreignCur, partner, saleJournal, revAcc } = foreignFixtures(db);
  const liabilities = search(db, 'account.account').filter((a) => a.account_type === 'liability_current' && accountInCompany(a, 1));
  assert.ok(liabilities.length >= 2, 'seed has at least two tax liability accounts');
  const accA = liabilities[0].id;
  const accB = liabilities[1].id;
  const accC = (liabilities[2] ?? liabilities[0]).id;

  // Largest merged display tax (20.00 = 10.00 + 10.00 across two accounts), while smaller tax (15.00) is the largest individual ledger group.
  const split20 = create(db, 'account.tax', {
    name: 'Split 20%',
    amount: 20,
    type_tax_use: 'sale',
    company_id: 1,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 50, account_id: accA },
      { repartition_type: 'tax', factor_percent: 50, account_id: accB },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 50, account_id: accA },
      { repartition_type: 'tax', factor_percent: 50, account_id: accB },
    ],
  });
  db = split20.db;

  const single15 = create(db, 'account.tax', {
    name: 'Single 15%',
    amount: 15,
    type_tax_use: 'sale',
    company_id: 1,
    invoice_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: accC },
    ],
    refund_repartition_line_ids: [
      { repartition_type: 'base', factor_percent: 100 },
      { repartition_type: 'tax', factor_percent: 100, account_id: accC },
    ],
  });
  db = single15.db;

  const roundDown05 = create(db, 'account.cash.rounding', {
    name: 'Biggest Down 0.05',
    rounding: 0.05,
    rounding_method: 'DOWN',
    strategy: 'biggest_tax',
  });
  db = roundDown05.db;

  // Untaxed = 200.02, taxes = 20.00 (10.00 + 10.00) + 15.00 = 35.00 -> raw total 235.02 -> cash rounding -0.02 doc (-0.01 company at rate 2.0).
  // Posting assigns -0.02 / -0.01 to Single 15% (15.00 > 10.00), yielding 20.00 / 10.00 and 14.98 / 7.49.
  const invRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    currency_id: foreignCur.id,
    invoice_currency_rate: 2.0,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_cash_rounding_id: roundDown05.id,
    invoice_line_ids: [
      { name: 'Split Line', account_id: revAcc.id, qty: 1, price_unit: 100.01, ...taxSnapshot(read(db, 'account.tax', split20.id), db) },
      { name: 'Single Line', account_id: revAcc.id, qty: 1, price_unit: 100.01, ...taxSnapshot(read(db, 'account.tax', single15.id), db) },
    ],
  }, { company_id: 1 });
  db = invRes.db;
  const company = read(db, 'res.company', 1);

  const assertMatches = (move, label) => {
    const bd = documentTaxBreakdown(db, move, move.invoice_line_ids);
    const info = invoiceCompanyCurrencyTaxes(db, move, company, bd);
    const totals = invoiceTaxTotals(db, move);
    assert.deepEqual(bd.map((r) => [r.label, r.amount]), [['Split 20%', 20], ['Single 15%', 14.98]], `${label}: doc column puts adjustment on Single 15%`);
    assert.deepEqual(info.breakdownCompany.map((r) => [r.label, r.companyAmount]), [['Split 20%', 10], ['Single 15%', 7.49]], `${label}: company column puts adjustment on Single 15%`);
    assert.equal(info.totalTaxCompany, 17.49, `${label}: totalTaxCompany matches adjusted sum`);
    assert.equal(totals.tax, 34.98, `${label}: invoiceTaxTotals matches adjusted tax total`);
  };

  // Draft
  const draftMove = read(db, 'account.move', invRes.id);
  assertMatches(draftMove, 'Draft');

  // Posted
  db = postMove(db, invRes.id);
  const postedMove = read(db, 'account.move', invRes.id);
  assertMatches(postedMove, 'Posted');

  // Booked journal items agree with both printed columns
  const bookedTaxLines = postedMove.line_ids.filter((l) => l.tax_id != null && !l.tax_zero && !l.tax_grid_base);
  const bookedSplitComp = bookedTaxLines.filter((l) => l.tax_id === split20.id).reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
  const bookedSingleComp = bookedTaxLines.filter((l) => l.tax_id === single15.id).reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
  assert.equal(+bookedSplitComp.toFixed(2), 10);
  assert.equal(+bookedSingleComp.toFixed(2), 7.49);

  // PrintDoc & PDF (English & Arabic) render the aligned column figures
  for (const langCode of ['en', 'ar']) {
    const html = await renderPrintHtml(db, 'account.move', postedMove.id, langCode);
    for (const num of ['20.00', '14.98', '10.00', '7.49', '17.49']) {
      assert.ok(html.includes(num), `PrintDoc (${langCode}) renders ${num}`);
    }
    const pdfText = extractPdfActualTexts(await generateInvoicePdf(db, postedMove, { lang: langCode }));
    for (const num of ['20.00', '14.98', '10.00', '7.49', '17.49']) {
      assert.ok(pdfText.includes(num), `PDF (${langCode}) renders ${num}`);
    }
  }

  // Incomplete draft fallback (plain rates with missing company default tax account): both columns still agree on the adjusted row.
  const incompleteDb = write(db, 'res.company', 1, { account_sale_tax_id: null });
  const incompleteRes = create(incompleteDb, 'account.move', {
    move_type: 'out_invoice',
    company_id: 1,
    partner_id: partner.id,
    journal_id: saleJournal.id,
    currency_id: foreignCur.id,
    invoice_currency_rate: 2.0,
    invoice_date: '2026-06-15',
    accounting_date: '2026-06-15',
    invoice_cash_rounding_id: roundDown05.id,
    invoice_line_ids: [
      { name: 'Plain 20%', account_id: revAcc.id, qty: 1, price_unit: 100.01, tax: 20 },
      { name: 'Plain 15%', account_id: revAcc.id, qty: 1, price_unit: 100.01, tax: 15 },
    ],
  }, { company_id: 1 });
  const incMove = read(incompleteRes.db, 'account.move', incompleteRes.id);
  const incBd = documentTaxBreakdown(incompleteRes.db, incMove, incMove.invoice_line_ids);
  const incInfo = invoiceCompanyCurrencyTaxes(incompleteRes.db, incMove, read(incompleteRes.db, 'res.company', 1), incBd);
  assert.deepEqual(incBd.map((r) => r.amount), [19.98, 15], 'incomplete draft doc column adjusts largest merged row');
  assert.deepEqual(incInfo.breakdownCompany.map((r) => r.companyAmount), [9.99, 7.5], 'incomplete draft company column adjusts the exact same row');
});


test('posted tax group snapshots retain booked identity, including legacy journal items', async () => {
  let db = seed();
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const oldGroup = create(db, 'account.tax.group', { name: 'Old VAT', sequence: 10 });
  const newGroup = create(oldGroup.db, 'account.tax.group', { name: 'New VAT', sequence: 20 });
  const tax = create(newGroup.db, 'account.tax', { name: 'Snapshot VAT', amount: 10, type_tax_use: 'sale', tax_group_id: oldGroup.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  db = tax.db;
  const before = taxSnapshot(read(db, 'account.tax', tax.id), db);
  db = write(db, 'account.tax', tax.id, { tax_group_id: newGroup.id });
  const after = taxSnapshot(read(db, 'account.tax', tax.id), db);
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: [
    { name: 'Old', account_id: revAcc.id, qty: 1, price_unit: 100, ...before },
    { name: 'New', account_id: revAcc.id, qty: 1, price_unit: 200, ...after },
  ] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const move = read(db, 'account.move', inv.id);
  const taxLines = move.line_ids.filter((l) => l.tax_id === tax.id && !l.tax_grid_base && !l.tax_zero);
  assert.deepEqual(taxLines.map((l) => [l.tax_group_id, l.credit, l.debit]), [[oldGroup.id, 10, 0], [newGroup.id, 20, 0]]);
  const groups = (m) => invoiceTaxTotals(db, m).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount]));
  assert.deepEqual(groups(move), [['Old VAT', 10], ['New VAT', 20]]);
  const legacy = { ...move, line_ids: move.line_ids.map(({ tax_group_id: _group, ...line }) => line) };
  assert.deepEqual(groups(legacy), [['Old VAT', 10], ['New VAT', 20]]);
  const ambiguous = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: [
    { name: 'Old', account_id: revAcc.id, qty: 1, price_unit: 100, ...before },
    { name: 'New', account_id: revAcc.id, qty: 1, price_unit: 100, ...after },
  ] }, { company_id: 1 });
  const ambiguousDb = postMove(ambiguous.db, ambiguous.id);
  const ambiguousMove = read(ambiguousDb, 'account.move', ambiguous.id);
  const unknown = { ...ambiguousMove, line_ids: ambiguousMove.line_ids.map(({ tax_group_id: _group, tax_base: _base, ...line }) => line) };
  assert.deepEqual(groups(unknown), [['Taxes', 20]], 'indistinguishable legacy groups remain unattributed');
  const rounding = create(db, 'account.cash.rounding', { name: 'Round down', rounding: 0.05, rounding_method: 'DOWN', strategy: 'biggest_tax' });
  const rounded = create(rounding.db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_cash_rounding_id: rounding.id, invoice_line_ids: [
    { name: 'Old', account_id: revAcc.id, qty: 1, price_unit: 100, ...before },
    { name: 'New', account_id: revAcc.id, qty: 1, price_unit: 200.03, ...after },
  ] }, { company_id: 1 });
  db = postMove(rounded.db, rounded.id);
  const roundedMove = read(db, 'account.move', rounded.id);
  const legacyRounded = { ...roundedMove, line_ids: roundedMove.line_ids.map(({ tax_group_id: _group, ...line }) => line) };
  assert.deepEqual(groups(legacyRounded), [['Old VAT', 10], ['New VAT', 19.97]]);
  for (const lang of ['en', 'ar']) {
    const html = await renderPrintHtml(db, 'account.move', move.id, lang);
    const pdf = extractPdfActualTexts(await generateInvoicePdf(db, move, { lang }));
    for (const amount of ['10.00', '20.00']) {
      assert.ok(html.includes(amount));
      assert.ok(pdf.includes(amount));
    }
  }
});

test('posted tax detail and totals survive a company rounding method change', async () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line', display_invoice_amount_total_words: true });
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', qr_code_method: 'zatca', invoice_line_ids: [
    { name: 'A', account_id: revAcc.id, qty: 1, price_unit: 0.05, tax: 10 },
    { name: 'B', account_id: revAcc.id, qty: 1, price_unit: 0.05, tax: 10 },
  ] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const move = read(db, 'account.move', inv.id);
  const journal = structuredClone(move.line_ids);
  const booked = journal.filter((l) => l.tax_name && !l.tax_grid_base && !l.tax_zero).reduce((s, l) => s + (l.credit || 0) - (l.debit || 0), 0);
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const refreshed = read(db, 'account.move', inv.id);
  const totals = invoiceTaxTotals(db, refreshed);
  const detail = documentTaxBreakdown(db, refreshed, refreshed.invoice_line_ids);
  assert.equal(booked, 0.02);
  assert.equal(totals.tax, booked);
  assert.equal(detail.reduce((s, r) => s + r.amount, 0), booked);
  assert.equal(totals.total, 0.12);
  assert.equal(refreshed.amount_total, 0.11);
  assert.equal(totals.rounding_amount, 0);
  const payload = invoiceQrPayload(invoiceQrSettingsForCompany(db, read(db, 'res.company', 1), refreshed), read(db, 'res.company', 1), refreshed, null, db);
  const data = Buffer.from(payload, 'base64');
  const fields = {};
  for (let pos = 0; pos < data.length;) { const tag = data[pos++]; const length = data[pos++]; fields[tag] = data.subarray(pos, pos + length).toString('utf8'); pos += length; }
  assert.equal(fields[4], '0.12');
  assert.equal(fields[5], '0.02');
  assert.deepEqual(read(db, 'account.move', inv.id).line_ids, journal);
  await mountComponent(db, React.createElement(FormView, { leaf: { key: 'invoices', model: 'account.move', ...salesInvoiceView }, id: inv.id, base: '#/accounting/invoices', params: new URLSearchParams('view=form') }), async ({ host }) => {
    assert.match(find(host, (n) => n.className === 'grand').textContent, /0\.12/);
  });
  const html = await renderPrintHtml(db, 'account.move', inv.id);
  assert.match(html, /class="grand"[^>]*><dt>[^<]*<\/dt><dd>[^<]*0\.12/);
  const words = amountInWords(0.12, read(db, 'res.currency', refreshed.currency_id ?? read(db, 'res.company', 1).currency_id), { lang: 'en' });
  assert.ok(html.includes(words));
  const pdfText = extractPdfActualTexts(await generateInvoicePdf(db, refreshed));
  assert.ok(pdfText.includes('0.12'));
  assert.ok(pdfText.includes(words));
  assert.equal(JSON.parse(invoicePdfFingerprint(db, inv.id)).totalWords, words);
  assert.equal(resolveInvoicePdfQr(db, refreshed).qrPayload, payload);
  const draftDb = resetMove(db, inv.id).db;
  const draft = read(draftDb, 'account.move', inv.id);
  assert.equal(draft.state, 'draft');
  assert.equal(invoiceQrPayload(invoiceQrSettingsForCompany(draftDb, read(draftDb, 'res.company', 1), draft), read(draftDb, 'res.company', 1), draft, null, draftDb), null);
  assert.equal(invoiceTotalInWords(draftDb, draft, read(draftDb, 'res.company', 1)), amountInWords(0.11, read(draftDb, 'res.currency', draft.currency_id ?? read(draftDb, 'res.company', 1).currency_id), { lang: 'en' }));
});

test('legacy global-rounding group remains visible when current per-line tax rounds to zero', async () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const old = create(db, 'account.tax.group', { name: 'Small VAT', sequence: 10 });
  const newer = create(old.db, 'account.tax.group', { name: 'Large VAT', sequence: 20 });
  const tax = create(newer.db, 'account.tax', { name: 'VAT', amount: 10, type_tax_use: 'sale', tax_group_id: old.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  db = tax.db;
  const before = taxSnapshot(read(db, 'account.tax', tax.id), db);
  db = write(db, 'account.tax', tax.id, { tax_group_id: newer.id });
  const after = taxSnapshot(read(db, 'account.tax', tax.id), db);
  const line = (price, snapshot) => ({ name: 'Item', account_id: revAcc.id, qty: 1, price_unit: price, ...snapshot });
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: [line(0.04, before), line(0.04, before), line(100, after)] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const posted = read(db, 'account.move', inv.id);
  const legacy = posted.line_ids.map(({ tax_group_id: _group, ...item }) => item);
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: legacy } : m) } };
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line' });
  const move = read(db, 'account.move', inv.id);
  assert.deepEqual(invoiceTaxTotals(db, move).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Small VAT', 0.01], ['Large VAT', 10]]);
  await mountComponent(db, React.createElement(FormView, { leaf: { key: 'invoices', model: 'account.move', ...salesInvoiceView }, id: inv.id, base: '#/accounting/invoices', params: new URLSearchParams('view=form') }), async ({ host }) => assert.match(host.textContent, /Small VAT.*0\.01.*Large VAT.*10\.00/));
  assert.match(await renderPrintHtml(db, 'account.move', inv.id), /Small VAT<\/dt><dd>[^<]*0\.01/);
  assert.match(extractPdfActualTexts(await generateInvoicePdf(db, move)), /Small VAT[\s\S]*0\.01[\s\S]*Large VAT[\s\S]*10\.00/);
  const restored = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  assert.deepEqual(invoiceTaxTotals(restored, read(restored, 'account.move', inv.id)).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Small VAT', 0.01], ['Large VAT', 10]]);
  const draftDb = resetMove(restored, inv.id).db;
  assert.equal(read(draftDb, 'account.move', inv.id).state, 'draft');
  const reposted = postMove(draftDb, inv.id);
  const repostedMove = read(reposted, 'account.move', inv.id);
  assert.deepEqual(repostedMove.line_ids.filter((l) => l.tax_id === tax.id && !l.tax_grid_base).map((l) => l.tax_group_id), [old.id, newer.id]);
});

test('legacy foreign mixed-discount tax bases retain historical group allocations', async () => {
  let db = seed();
  const { foreignCur, partner, saleJournal, revAcc } = foreignFixtures(db);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const old = create(db, 'account.tax.group', { name: 'First VAT', sequence: 10 });
  const newer = create(old.db, 'account.tax.group', { name: 'Second VAT', sequence: 20 });
  const tax = create(newer.db, 'account.tax', { name: 'VAT', amount: 10, type_tax_use: 'sale', tax_group_id: old.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  const term = create(tax.db, 'account.payment.term', { name: 'Mixed 2%', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'mixed', line_ids: [{ value_type: 'percent', value: 100, nb_days: 30 }] });
  db = term.db;
  const before = taxSnapshot(read(db, 'account.tax', tax.id), db);
  db = write(db, 'account.tax', tax.id, { tax_group_id: newer.id });
  const after = taxSnapshot(read(db, 'account.tax', tax.id), db);
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id, invoice_currency_rate: 2, invoice_date: '2026-06-15', invoice_payment_term_id: term.id, invoice_line_ids: [
    { name: 'First', account_id: revAcc.id, qty: 1, price_unit: 0.27, ...before },
    { name: 'Second', account_id: revAcc.id, qty: 1, price_unit: 1, ...after },
  ] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const move = read(db, 'account.move', inv.id);
  const legacy = { ...move, line_ids: move.line_ids.map(({ tax_group_id, ...item }) => item.tax_id === tax.id && !item.tax_grid_base ? { ...item, tax_base: tax_group_id === old.id ? 0.14 : item.tax_base } : item) };
  assert.deepEqual(invoiceTaxTotals(db, legacy).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['First VAT', 0.03], ['Second VAT', 0.1]]);
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: legacy.line_ids } : m) } };
  await mountComponent(db, React.createElement(FormView, { leaf: { key: 'invoices', model: 'account.move', ...salesInvoiceView }, id: inv.id, base: '#/accounting/invoices', params: new URLSearchParams('view=form') }), async ({ host }) => assert.match(host.textContent, /First VAT.*0\.03.*Second VAT.*0\.10/));
  assert.match(await renderPrintHtml(db, 'account.move', inv.id), /First VAT<\/dt><dd>[^<]*0\.03/);
  assert.match(extractPdfActualTexts(await generateInvoicePdf(db, read(db, 'account.move', inv.id))), /First VAT[\s\S]*0\.03[\s\S]*Second VAT[\s\S]*0\.10/);
  const credit = create(db, 'account.move', { move_type: 'out_refund', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id, invoice_currency_rate: 2, invoice_date: '2026-06-15', invoice_payment_term_id: term.id, invoice_line_ids: move.invoice_line_ids }, { company_id: 1 });
  const creditDb = postMove(credit.db, credit.id);
  const creditMove = read(creditDb, 'account.move', credit.id);
  const legacyCredit = { ...creditMove, line_ids: creditMove.line_ids.map(({ tax_group_id, ...item }) => item.tax_id === tax.id && !item.tax_grid_base ? { ...item, tax_base: tax_group_id === old.id ? 0.14 : item.tax_base } : item) };
  assert.deepEqual(invoiceTaxTotals(creditDb, legacyCredit).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['First VAT', 0.03], ['Second VAT', 0.1]]);
});

test('large dense legacy tax buckets stay unattributed', () => {
  let db = seed();
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const first = create(db, 'account.tax.group', { name: 'VAT 0' });
  const tax = create(first.db, 'account.tax', { name: 'VAT', amount: 10, type_tax_use: 'sale', tax_group_id: first.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  db = tax.db;
  const lines = [];
  for (let i = 0; i < 9; i += 1) {
    if (i) { const group = create(db, 'account.tax.group', { name: `VAT ${i}` }); db = write(group.db, 'account.tax', tax.id, { tax_group_id: group.id }); }
    lines.push({ name: 'Item', account_id: revAcc.id, qty: 1, price_unit: i === 8 ? 200 : 100, ...taxSnapshot(read(db, 'account.tax', tax.id), db) });
  }
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: lines }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const move = read(db, 'account.move', inv.id);
  const legacy = { ...move, line_ids: move.line_ids.map(({ tax_group_id: _group, ...item }) => item) };
  assert.deepEqual(invoiceTaxTotals(db, legacy).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Taxes', 100]]);
});

test('legacy tax snapshots retain groups when reconstructed amounts cross after rounding changes', async () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line' });
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const oldGroup = create(db, 'account.tax.group', { name: 'Old VAT', sequence: 10 });
  const newGroup = create(oldGroup.db, 'account.tax.group', { name: 'New VAT', sequence: 20 });
  const tax = create(newGroup.db, 'account.tax', { name: 'Snapshot VAT', amount: 10, type_tax_use: 'sale', tax_group_id: oldGroup.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  db = tax.db;
  const before = taxSnapshot(read(db, 'account.tax', tax.id), db);
  db = write(db, 'account.tax', tax.id, { tax_group_id: newGroup.id });
  const after = taxSnapshot(read(db, 'account.tax', tax.id), db);
  const line = (snapshot) => ({ name: 'Small', account_id: revAcc.id, qty: 1, price_unit: 0.05, ...snapshot });
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: [line(before), line(before), line(after), line(after), line(after)] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const posted = read(db, 'account.move', inv.id);
  const forgedGroupLines = posted.line_ids.map((l) => l.tax_id === tax.id && !l.tax_grid_base ? { ...l, tax_group_id: newGroup.id } : l);
  assert.throws(() => write(db, 'account.move', inv.id, { line_ids: forgedGroupLines }), /posted|edit|draft/i);
  const forgedGroup = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: forgedGroupLines } : m) } };
  assert.throws(() => applyDiff(db, diffDb(db, forgedGroup), { user: read(db, 'res.users', 1) }), /posted|edit|draft/i);
  const legacyLines = posted.line_ids.map(({ tax_group_id: _group, ...item }) => item);
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: legacyLines } : m) } };
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const legacy = read(db, 'account.move', inv.id);
  assert.deepEqual(invoiceTaxTotals(db, legacy).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Old VAT', 0.02], ['New VAT', 0.03]]);
  const forgedLines = legacy.line_ids.map((l) => l.tax_id === tax.id && !l.tax_grid_base ? { ...l, tax_base: 999 } : l);
  assert.throws(() => write(db, 'account.move', inv.id, { line_ids: forgedLines }), /posted|edit|draft/i);
  const forged = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: forgedLines } : m) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged), { user: read(db, 'res.users', 1) }), /posted|edit|draft/i);
  await mountComponent(db, React.createElement(FormView, { leaf: { key: 'invoices', model: 'account.move', ...salesInvoiceView }, id: inv.id, base: '#/accounting/invoices', params: new URLSearchParams('view=form') }), async ({ host }) => {
    assert.match(host.textContent, /Old VAT.*0\.02.*New VAT.*0\.03/);
  });
  const html = await renderPrintHtml(db, 'account.move', inv.id);
  assert.match(html, /Old VAT<\/dt><dd>[^<]*0\.02/);
  assert.match(html, /New VAT<\/dt><dd>[^<]*0\.03/);
  const pdf = extractPdfActualTexts(await generateInvoicePdf(db, legacy));
  assert.match(pdf, /Old VAT[\s\S]*0\.02[\s\S]*New VAT[\s\S]*0\.03/);
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line' });
  const { foreignCur } = foreignFixtures(db);
  const credit = create(db, 'account.move', { move_type: 'out_refund', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id, invoice_currency_rate: 2, invoice_date: '2026-06-15', invoice_line_ids: [line(before), line(before), line(after), line(after), line(after)] }, { company_id: 1 });
  db = postMove(credit.db, credit.id);
  const creditMove = read(db, 'account.move', credit.id);
  const legacyCreditLines = creditMove.line_ids.map(({ tax_group_id: _group, ...item }) => item);
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === credit.id ? { ...m, line_ids: legacyCreditLines } : m) } };
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  assert.deepEqual(invoiceTaxTotals(db, read(db, 'account.move', credit.id)).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Old VAT', 0.02], ['New VAT', 0.03]]);
  const reset = resetMove(db, credit.id).db;
  assert.deepEqual(invoiceTaxTotals(reset, read(reset, 'account.move', credit.id)).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Old VAT', 0.01], ['New VAT', 0.02]]);
});

test('legacy price-included tax groups do not swap when a reconstructed base collides', async () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line' });
  const { partner, saleJournal, revAcc } = findFixtures(db, 1);
  const taxAcc = search(db, 'account.account').find((a) => a.code === '251000');
  const oldGroup = create(db, 'account.tax.group', { name: 'Old VAT', sequence: 10 });
  const newGroup = create(oldGroup.db, 'account.tax.group', { name: 'New VAT', sequence: 20 });
  const tax = create(newGroup.db, 'account.tax', { name: 'Included VAT', amount: 20, price_include: true, type_tax_use: 'sale', tax_group_id: oldGroup.id, ...defaultTaxRepartitionLines(taxAcc.id) });
  db = tax.db;
  const before = taxSnapshot(read(db, 'account.tax', tax.id), db);
  db = write(db, 'account.tax', tax.id, { tax_group_id: newGroup.id, amount: 5 });
  const after = taxSnapshot(read(db, 'account.tax', tax.id), db);
  const line = (price, snapshot) => ({ name: 'Included', account_id: revAcc.id, qty: 1, price_unit: price, ...snapshot });
  const inv = create(db, 'account.move', { move_type: 'out_invoice', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, invoice_date: '2026-06-15', invoice_line_ids: [line(0.05, before), line(0.05, before), line(0.05, before), line(0.13, after)] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  const posted = read(db, 'account.move', inv.id);
  const legacyLines = posted.line_ids.map(({ tax_group_id: _group, ...item }) => item);
  db = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].map((m) => m.id === inv.id ? { ...m, line_ids: legacyLines } : m) } };
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const legacy = read(db, 'account.move', inv.id);
  assert.deepEqual(invoiceTaxTotals(db, legacy).subtotals.flatMap((s) => s.groups.map((g) => [g.name, g.amount])), [['Old VAT', 0.03], ['New VAT', 0.01]]);
  await mountComponent(db, React.createElement(FormView, { leaf: { key: 'invoices', model: 'account.move', ...salesInvoiceView }, id: inv.id, base: '#/accounting/invoices', params: new URLSearchParams('view=form') }), async ({ host }) => {
    assert.match(host.textContent, /Old VAT.*0\.03.*New VAT.*0\.01/);
  });
  const html = await renderPrintHtml(db, 'account.move', inv.id);
  assert.match(html, /Old VAT<\/dt><dd>[^<]*0\.03/);
  assert.match(html, /New VAT<\/dt><dd>[^<]*0\.01/);
  const pdf = extractPdfActualTexts(await generateInvoicePdf(db, legacy));
  assert.match(pdf, /Old VAT[\s\S]*0\.03[\s\S]*New VAT[\s\S]*0\.01/);
});

test('foreign credit note verification and words use posted document amounts and draft fallback', async () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_per_line', display_invoice_amount_total_words: true });
  const { foreignCur, partner, saleJournal, revAcc } = foreignFixtures(db);
  const inv = create(db, 'account.move', { move_type: 'out_refund', company_id: 1, partner_id: partner.id, journal_id: saleJournal.id, currency_id: foreignCur.id, invoice_currency_rate: 2, invoice_date: '2026-06-15', qr_code_method: 'zatca', invoice_line_ids: [
    { name: 'A', account_id: revAcc.id, qty: 1, price_unit: 0.05, tax: 10 },
    { name: 'B', account_id: revAcc.id, qty: 1, price_unit: 0.05, tax: 10 },
  ] }, { company_id: 1 });
  db = postMove(inv.db, inv.id);
  db = write(db, 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const move = read(db, 'account.move', inv.id);
  const company = read(db, 'res.company', 1);
  const payload = invoiceQrPayload(invoiceQrSettingsForCompany(db, company, move), company, move, foreignCur.name, db);
  const data = Buffer.from(payload, 'base64');
  const fields = {};
  for (let pos = 0; pos < data.length;) { const tag = data[pos++]; const length = data[pos++]; fields[tag] = data.subarray(pos, pos + length).toString('utf8'); pos += length; }
  assert.equal(fields[4], '0.12');
  assert.equal(fields[5], '0.02');
  const words = amountInWords(0.12, foreignCur, { lang: 'en' });
  assert.equal(invoiceTotalInWords(db, move, company), words);
  const html = await renderPrintHtml(db, 'account.move', inv.id);
  assert.ok(html.includes(words));
  assert.ok(extractPdfActualTexts(await generateInvoicePdf(db, move)).includes(words));
  const withoutLedger = { ...move, line_ids: [] };
  assert.equal(invoiceQrPayload(invoiceQrSettingsForCompany(db, company, withoutLedger), company, withoutLedger, foreignCur.name, db), invoiceQrPayload(invoiceQrSettingsForCompany(db, company, withoutLedger), company, withoutLedger, foreignCur.name));
  assert.equal(invoiceTotalInWords(db, withoutLedger, company), amountInWords(withoutLedger.amount_total, foreignCur, { lang: 'en' }));
  const draftDb = resetMove(db, inv.id).db;
  const draft = read(draftDb, 'account.move', inv.id);
  assert.equal(invoiceTotalInWords(draftDb, draft, company), amountInWords(0.11, foreignCur, { lang: 'en' }));
  assert.equal(invoiceQrPayload(invoiceQrSettingsForCompany(draftDb, company, draft), company, draft, foreignCur.name, draftDb), null);
});


function reviewSignaturePng() {
  const chunk = (type, data) => { const out = Buffer.alloc(data.length + 12); out.writeUInt32BE(data.length); out.write(type, 4); data.copy(out, 8); return out; };
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1, 4); header[8] = 8; header[9] = 6;
  const bytes = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(Buffer.from([0, 255, 0, 0, 128]))), chunk('IEND', Buffer.alloc(0))]);
  return { name: 'signature.png', type: 'image/png', size: bytes.length, data: `data:image/png;base64,${bytes.toString('base64')}` };
}

test('Arabic invoice PDF contains the complete frozen signer name and signature image', async () => {
  let db = write(seed(), 'res.company', 1, { sign_invoice: true });
  const name = '\u0645\u062d\u0645\u062f \u0623\u062d\u0645\u062f \u0627\u0644\u0633\u064a\u062f \u0639\u0628\u062f \u0627\u0644\u0631\u062d\u0645\u0646';
  db = write(db, 'hr.employee', 2, { name, sign_signature: reviewSignaturePng() });
  const invoice = createOutInvoice(db);
  db = postMove(write(invoice.db, 'account.move', invoice.id, { invoice_user_id: 2 }), invoice.id, { login: 'manager', isAdmin: true });
  const pdf = await generateInvoicePdf(db, read(db, 'account.move', invoice.id), { lang: 'ar' });
  assert.match(pdf.toString('latin1'), /\/Subtype\s*\/Image/);
  const actual = extractPdfActualTexts(pdf).replace(/\s+/g, '');
  assert.ok(actual.includes(name.replace(/\s+/g, '')));
});

test('inactive signature profile edits do not prevent archival after a concurrent send', async () => {
  const { setActor } = await import('./models/actor.js');
  const smtp = fakeSmtp(); const port = await smtp.listen();
  const sql = new DatabaseSync(':memory:'); const blobs = openBlobs(sql);
  const cfg = { host: '127.0.0.1', port, secure: false, user: 'mailer@example.com', pass: 'secret', from: 'mailer@example.com' };
  try {
    let base = seed(); base = write(base, 'hr.employee', 2, { user_login: 'review-manager', sign_signature: reviewSignaturePng() });
    setActor({ login: 'review-manager', isAdmin: true });
    const { db, id, send } = postedInvoiceToSend(base);
    const out = await sendDocumentRaw(cfg, db, { name: 'Admin', isAdmin: true }, { model: 'account.move', id, send }, { blobs, writeOptions: ADMIN_OPTS, generatePdf: async () => FAKE_PDF });
    const edited = write(db, 'hr.employee', 2, { name: 'Changed Later', sign_signature: null });
    const result = recordSent(edited, db, out.db, ADMIN_OPTS, { document: { model: 'account.move', id }, pendingBlob: out.pendingBlob });
    assert.equal(result.keptBlob?.id, out.pendingBlob.id);
    assert.equal(read(result.db, 'account.move', id).is_move_sent, true);
  } finally { setActor(null); sql.close(); await smtp.close(); }
});
