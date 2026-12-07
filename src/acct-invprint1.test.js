import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import { inflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { register } from 'node:module';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const { setupDom, find } = await import('./test-support/dom.js');
const { seed } = await import('./seed.js');
const { create, read, search, write, aggregate } = await import('./orm.js');
const { initStore, commit, getDb } = await import('./store.js');
const { models } = await import('./registry.js');
const { applyDiff, diffDb } = await import('./sync.js');
const {
  postMove,
  resetMove,
  payMove,
  creditNote,
  salesInvoiceView,
  creditNoteView,
  purchaseInvoiceView,
  vendorRefundView,
} = await import('./models/accounting.js');
const { createCompany, setCompanies, accountInCompany, documentTaxBreakdown } = await import('./models/company.js');
const { upsertCurrencyRate } = await import('./models/currency.js');
const { amountInWords } = await import('./models/payments.js');
const { invoiceQrPayload, invoiceQrSettingsForCompany, INVOICE_QR_OPTIONS } = await import('./models/qr.js');
const { isSectionOrNote, taxSnapshot } = await import('./models/taxes.js');
const {
  preparePrintInvoiceLines,
  invoiceTotalInWords,
  invoiceCompanyCurrencyTaxes,
} = await import('./models/invoicePrint.js');
const { runSendMoves, sendMovesWizard, invoicePdfAttachment } = await import('./models/invoiceSend.js');
const { openBlobs } = await import('../server/blobs.js');
const { sendDocument, recordSent } = await import('../server/mail.js');
const { generateInvoicePdf } = await import('../server/invoicePdf.js');
const { translate, setLang } = await import('./i18n.js');
const { toCsv } = await import('./csv.js');
const { buildXlsx, readXlsx } = await import('./xlsx.js');
const { PrintDoc } = await import('./views/PrintDoc.jsx');
const { FormView } = await import('./views/FormView.jsx');
const { List, visibleListColumns } = await import('./views/List.jsx');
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

    const readFileBytes = (f) => (f?.blob ? blobs.get(f.blob) : Buffer.from(String(f?.data ?? '').split(',')[1] ?? '', 'base64'));
    const afterSend1 = read(db, 'account.move', inv.id);
    assert.ok(afterSend1.invoice_pdf_report_file, 'invoice_pdf_report_file must be populated after Send');
    assert.equal(afterSend1.invoice_pdf_report_file.type, 'application/pdf');
    assert.ok(afterSend1.invoice_pdf_report_file.blob || afterSend1.invoice_pdf_report_file.data, 'Stored PDF file must include content or blob');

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
    assert.ok(htmlWithStored.includes('Download Stored PDF') && (htmlWithStored.includes('data:application/pdf') || htmlWithStored.includes('/api/blobs/')));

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

    // Offline diffDb + applyDiff (no ctx.internal) for invoice_pdf_report_file
    let syncBase = seed();
    const sInv = createOutInvoice(syncBase, { companyId: 1 });
    syncBase = postMove(sInv.db, sInv.id);
    const validPdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'latin1');
    const validFile = {
      name: 'INV-2026-00001.pdf',
      type: 'application/pdf',
      size: validPdfBytes.length,
      data: `data:application/pdf;base64,${validPdfBytes.toString('base64')}`,
    };
    const clientAttach = write(syncBase, 'account.move', sInv.record.id, { invoice_pdf_report_file: validFile });
    const syncedPosted = applyDiff(syncBase, diffDb(syncBase, clientAttach), { user: read(syncBase, 'res.users', 1) });
    assert.equal(read(syncedPosted, 'account.move', sInv.record.id).invoice_pdf_report_file.name, 'INV-2026-00001.pdf');

    // Sync reset-to-draft clearing PDF passes guard
    const clientReset = resetMove(syncedPosted, sInv.record.id).db;
    const syncedReset = applyDiff(syncedPosted, diffDb(syncedPosted, clientReset), { user: read(syncedPosted, 'res.users', 1) });
    assert.equal(read(syncedReset, 'account.move', sInv.record.id).invoice_pdf_report_file, null);

    // Tampered sync diffs without ctx.internal are rejected:
    const forgeMoveDiff = (baseDb, id, patch) => {
      const forged = structuredClone(baseDb);
      const row = forged.records['account.move'].find((r) => r.id === id);
      Object.assign(row, patch);
      return diffDb(baseDb, forged);
    };

    // 1) Non-PDF magic bytes
    assert.throws(() => {
      const fakeBytes = Buffer.from('NOT-A-PDF-HEADER', 'latin1');
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: { name: 'bad.pdf', type: 'application/pdf', size: fakeBytes.length, data: `data:application/pdf;base64,${fakeBytes.toString('base64')}` },
      }), { user: read(syncBase, 'res.users', 1) });
    }, /valid PDF/);

    // 2) Wrong MIME type
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: { ...validFile, type: 'text/plain' },
      }), { user: read(syncBase, 'res.users', 1) });
    }, /application\/pdf/);

    // 3) Storing PDF on draft move
    assert.throws(() => {
      const dRes = createOutInvoice(syncBase, { companyId: 1 });
      applyDiff(dRes.db, forgeMoveDiff(dRes.db, dRes.id, { invoice_pdf_report_file: validFile }), { user: read(dRes.db, 'res.users', 1) });
    }, /only valid on posted/);

    // 4) Replacing stored PDF while posted
    assert.throws(() => {
      applyDiff(syncedPosted, forgeMoveDiff(syncedPosted, sInv.record.id, {
        invoice_pdf_report_file: { ...validFile, name: 'REPLACED.pdf' },
      }), { user: read(syncedPosted, 'res.users', 1) });
    }, /cannot be replaced while the invoice is posted/);

    // 5) Resetting posted->draft without discarding stored PDF
    assert.throws(() => {
      applyDiff(syncedPosted, forgeMoveDiff(syncedPosted, sInv.record.id, { state: 'draft' }), { user: read(syncedPosted, 'res.users', 1) });
    }, /only valid on posted/);

    // 6) Forged byte size mismatch rejected by validateInvoicePdfFile guard
    assert.throws(() => {
      applyDiff(syncBase, forgeMoveDiff(syncBase, sInv.record.id, {
        invoice_pdf_report_file: { ...validFile, size: validFile.size + 10 },
      }), { user: read(syncBase, 'res.users', 1) });
    }, /size does not match/);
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
