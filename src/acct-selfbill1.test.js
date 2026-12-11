import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { inflateSync } from 'node:zlib';
import { setupDom, find } from './test-support/dom.js';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { applyDiff, diffDb } from './sync.js';
import { duplicateValues } from './duplicate.js';
import {
  creditNote,
  defaultInvoiceMailTemplate,
  moveDocumentBaseTitle,
  moveDocumentTitle,
  postMove,
  postedInvoiceLines,
  resetMove,
  runSendMoves,
  selfBillingStartingSequence,
  sendMovesWizard,
} from './models/accounting.js';
import { accountId } from './models/ledger.js';
import { INVOICE_PDF_REPORTS, createCompany, effectiveInvoicePdfReportId } from './models/company.js';
import { models } from './models/index.js';
import { translate } from './i18n.js';
import { generateInvoicePdf } from '../server/invoicePdf.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const textOf = (node) => (node.nodeType === 3 ? node.nodeValue : (node.childNodes ?? []).map(textOf).join(''));
const props = (node) => node?.[Object.keys(node).find((k) => k.startsWith('__reactProps$'))];

function readPdfLiteralString(txt, startParen) {
  const bytes = [];
  let depth = 1;
  let i = startParen + 1;
  while (i < txt.length && depth > 0) {
    const ch = txt[i++];
    if (ch === '\\') {
      const nxt = txt[i++];
      if (nxt === 'n') bytes.push(10);
      else if (nxt === 'r') bytes.push(13);
      else if (nxt === 't') bytes.push(9);
      else if (nxt === 'b') bytes.push(8);
      else if (nxt === 'f') bytes.push(12);
      else if (nxt >= '0' && nxt <= '7') {
        let oct = nxt;
        while (txt[i] >= '0' && txt[i] <= '7' && oct.length < 3) oct += txt[i++];
        bytes.push(parseInt(oct, 8));
      } else if (nxt !== undefined) {
        bytes.push(nxt.charCodeAt(0));
      }
    } else if (ch === '(') {
      depth++;
      bytes.push(ch.charCodeAt(0));
    } else if (ch === ')') {
      depth--;
      if (depth > 0) bytes.push(ch.charCodeAt(0));
    } else {
      bytes.push(ch.charCodeAt(0));
    }
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    let out = '';
    for (let j = 2; j < bytes.length; j += 2) out += String.fromCharCode((bytes[j] << 8) | bytes[j + 1]);
    return out;
  }
  return Buffer.from(bytes).toString('latin1');
}

function inspectPdfText(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const cmaps = new Map();
  const pageFontRefs = {};
  const contentStreams = [];
  for (const m of raw.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const objId = m[1];
    const body = m[2];
    if (body.includes('/Font <<')) {
      for (const fm of body.matchAll(/\/(F\d+)\s+(\d+)\s+0\s+R/g)) pageFontRefs[fm[1]] = fm[2];
    }
    if (body.includes('/ToUnicode')) {
      const um = /\/ToUnicode\s+(\d+)\s+0\s+R/.exec(body);
      if (um) pageFontRefs[`obj_${objId}`] = um[1];
    }
    if (!body.includes('stream\n') || !body.includes('\nendstream')) continue;
    const objStart = pdfBuffer.indexOf(Buffer.from(m[0].slice(0, 40), 'latin1'));
    const rawStart = pdfBuffer.indexOf(Buffer.from('stream\n', 'latin1'), objStart) + 7;
    const rawEnd = pdfBuffer.indexOf(Buffer.from('\nendstream', 'latin1'), rawStart);
    let data = pdfBuffer.subarray(rawStart, rawEnd);
    if (body.includes('/FlateDecode')) data = inflateSync(data);
    const txt = data.toString('latin1');
    if (txt.includes('begincmap')) {
      const cmap = new Map();
      for (const rm of txt.matchAll(/<([0-9a-f]+)>\s+<([0-9a-f]+)>\s+\[([^\]]+)\]/gi)) {
        let cid = parseInt(rm[1], 16);
        for (const gm of rm[3].matchAll(/<([0-9a-f]*)>/gi)) {
          let u = '';
          for (let i = 0; i < gm[1].length; i += 4) u += String.fromCodePoint(parseInt(gm[1].slice(i, i + 4), 16));
          cmap.set(cid.toString(16).padStart(4, '0').toLowerCase(), u);
          cid++;
        }
      }
      for (const bm of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/gi)) {
        for (const pm of bm[1].matchAll(/<([0-9a-f]+)>\s+<([0-9a-f]*)>/gi)) {
          let u = '';
          for (let i = 0; i < pm[2].length; i += 4) u += String.fromCodePoint(parseInt(pm[2].slice(i, i + 4), 16));
          cmap.set(pm[1].toLowerCase(), u);
        }
      }
      cmaps.set(objId, cmap);
    } else if (txt.includes('BT') && (txt.includes('TJ') || txt.includes('/ActualText'))) {
      contentStreams.push(txt);
    }
  }
  const actualTexts = [];
  const chunks = [];
  for (const stream of contentStreams) {
    let idx = 0;
    while ((idx = stream.indexOf('/ActualText', idx)) !== -1) {
      const paren = stream.indexOf('(', idx);
      if (paren === -1) break;
      actualTexts.push(readPdfLiteralString(stream, paren));
      idx = paren + 1;
    }
    let activeFont = null;
    for (const token of stream.matchAll(/\/(F\d+)\s+[\d.]+\s+Tf|<([0-9a-f]+)>|\[([^\]]+)\]\s*TJ/gi)) {
      if (token[1]) activeFont = token[1];
      else {
        const fontObj = pageFontRefs[activeFont];
        const cmap = cmaps.get(pageFontRefs[`obj_${fontObj}`]);
        const hexParts = token[3] ? [...token[3].matchAll(/<([0-9a-f]+)>/gi)].map((x) => x[1]) : [token[2]];
        let decoded = '';
        for (const hex of hexParts) {
          for (let i = 0; i < hex.length; i += 4) {
            decoded += cmap?.get(hex.slice(i, i + 4).toLowerCase()) ?? '';
          }
        }
        if (decoded) chunks.push(decoded);
      }
    }
  }
  return actualTexts.length ? actualTexts.join(' ') : chunks.join(' ');
}

function makeSelfBillingJournal(db, opts = {}) {
  const expenseAcc = accountId(db, '600000', 1);
  return create(db, 'account.journal', {
    name: opts.name ?? 'Self Billing Bills',
    code: opts.code ?? 'BILL',
    type: opts.type ?? 'purchase',
    company_id: 1,
    default_account_id: expenseAcc,
    is_self_billing: opts.is_self_billing ?? true,
    refund_sequence: opts.refund_sequence ?? false,
    ...(opts.invoice_template_pdf_report_id !== undefined
      ? { invoice_template_pdf_report_id: opts.invoice_template_pdf_report_id }
      : {}),
  });
}

test('account.journal.is_self_billing field metadata, form visibility, and diff-verifiable guard', () => {
  const jDef = models['account.journal'];
  const sbField = jDef.fields.is_self_billing;
  assert.equal(sbField.type, 'boolean');
  assert.equal(sbField.label, 'Self Billing');
  assert.equal(
    sbField.help,
    'This journal is for self-billing invoices. Invoices will be created using a different sequence per partner.',
  );

  // Shown only on sale and purchase journal forms.
  const tabFields = (type) => jDef.form.tabs({ type }).flatMap((tb) => (tb.groups ?? []).flatMap((g) => (Array.isArray(g) ? g : g.fields ?? [])));
  assert.ok(tabFields('sale').includes('is_self_billing'));
  assert.ok(tabFields('purchase').includes('is_self_billing'));
  for (const type of ['bank', 'cash', 'credit', 'general']) {
    assert.ok(!tabFields(type).includes('is_self_billing'), `${type} journal must not show is_self_billing`);
  }

  let db = seed();
  // Seeded journals do not carry extra default keys.
  for (const j of db.records['account.journal']) {
    assert.equal('is_self_billing' in j, false);
    assert.equal('invoice_template_pdf_report_id' in j, false);
  }

  // Guard rejects is_self_billing on non-sale/non-purchase journals both via ORM and via sync.applyDiff.
  assert.throws(
    () => create(db, 'account.journal', { name: 'Bad SB', code: 'BADSB', type: 'general', is_self_billing: true }),
    /sale and purchase journals/i,
  );
  const gen = create(db, 'account.journal', { name: 'Misc', code: 'MSC2', type: 'general', company_id: 1 });
  db = gen.db;
  const forged = { ...db, records: { ...db.records, 'account.journal': db.records['account.journal'].map((j) => (j.id === gen.id ? { ...j, is_self_billing: true } : j)) } };
  assert.throws(() => applyDiff(db, diffDb(db, forged)), /sale and purchase journals/i);

  // Changing type away from purchase via onchange clears is_self_billing and invoice_template_pdf_report_id.
  const sb = makeSelfBillingJournal(db, { code: 'SBCLR', invoice_template_pdf_report_id: 'invoices_without_payment' });
  const changed = jDef.onchange({ ...read(sb.db, 'account.journal', sb.id), type: 'general' }, 'type', sb.db);
  assert.equal(changed.is_self_billing, false);
  assert.equal(changed.invoice_template_pdf_report_id, null);
});

test('self-billing sequencing is isolated per commercial partner and month, and refuses missing partner', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);

  const p1Res = create(db, 'res.partner', { name: 'Vendor Parent', supplier_rank: 1, email: 'v1@example.com' });
  const p1ContactRes = create(p1Res.db, 'res.partner', { name: 'Vendor Child Contact', parent_id: p1Res.id, email: 'c1@example.com' });
  const p2Res = create(p1ContactRes.db, 'res.partner', { name: 'Other Vendor', supplier_rank: 1, email: 'v2@example.com' });
  db = p2Res.db;

  // Give the self-billing journal a unique code (BILL is already used by seeded purchase journal).
  const sbRes = makeSelfBillingJournal(db, { code: 'SBILL', refund_sequence: true });
  db = sbRes.db;
  const journal = read(db, 'account.journal', sbRes.id);

  // Starting sequence helper matches "<CODE><commercial partner id 5-padded>/<year>/<month>/0000"
  const p1Pad = String(p1Res.id).padStart(5, '0');
  const p2Pad = String(p2Res.id).padStart(5, '0');
  assert.equal(
    selfBillingStartingSequence(db, journal, { move_type: 'in_invoice', partner_id: p1ContactRes.id, date: '2026-12-06' }),
    `SBILL${p1Pad}/2026/12/0000`,
  );
  assert.equal(
    selfBillingStartingSequence(db, journal, { move_type: 'in_refund', partner_id: p1Res.id, date: '2026-12-06' }),
    `RSBILL${p1Pad}/2026/12/0000`,
  );

  const postBill = (currentDb, { partnerId, date, moveType = 'in_invoice', journalId = sbRes.id }) => {
    const created = create(currentDb, 'account.move', {
      move_type: moveType,
      journal_id: journalId,
      partner_id: partnerId,
      invoice_date: date,
      date,
      invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
    });
    return { db: postMove(created.db, created.id), id: created.id };
  };

  // Partner 1 in 2026-12 -> 0001
  const b1 = postBill(db, { partnerId: p1Res.id, date: '2026-12-05' });
  db = b1.db;
  assert.equal(read(db, 'account.move', b1.id).name, `SBILL${p1Pad}/2026/12/0001`);

  // Child contact of Partner 1 in 2026-12 shares Partner 1's commercial partner sequence -> 0002
  const b2 = postBill(db, { partnerId: p1ContactRes.id, date: '2026-12-10' });
  db = b2.db;
  assert.equal(read(db, 'account.move', b2.id).name, `SBILL${p1Pad}/2026/12/0002`);

  // Partner 2 in 2026-12 starts independently at 0001
  const b3 = postBill(db, { partnerId: p2Res.id, date: '2026-12-12' });
  db = b3.db;
  assert.equal(read(db, 'account.move', b3.id).name, `SBILL${p2Pad}/2026/12/0001`);

  // Partner 1 in next month (2027-01) starts independently at 0001
  const b4 = postBill(db, { partnerId: p1Res.id, date: '2027-01-03' });
  db = b4.db;
  assert.equal(read(db, 'account.move', b4.id).name, `SBILL${p1Pad}/2027/01/0001`);

  // Partner 1 back in 2026-12 continues from 0002 -> 0003
  const b5 = postBill(db, { partnerId: p1Res.id, date: '2026-12-20' });
  db = b5.db;
  assert.equal(read(db, 'account.move', b5.id).name, `SBILL${p1Pad}/2026/12/0003`);

  // Refund on journal with refund_sequence=true uses RSBILL...0001
  const r1 = creditNote(db, read(db, 'account.move', b1.id), { date: '2026-12-21', journal_id: sbRes.id });
  db = postMove(r1.db, r1.id);
  assert.equal(read(db, 'account.move', r1.id).name, `RSBILL${p1Pad}/2026/12/0001`);

  // Posting without a partner is refused by both postMove and sync.applyDiff
  const noPartner = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    invoice_date: '2026-12-22',
    date: '2026-12-22',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 50, account_id: expenseAcc, tax: 0 }],
  });
  assert.throws(
    () => postMove(noPartner.db, noPartner.id),
    /partner is required/i,
  );
  const forgedName = 'FORGED/1';
  const forgedLines = postedInvoiceLines(noPartner.db, read(noPartner.db, 'account.move', noPartner.id), forgedName).line_ids;
  const forgedPosted = {
    ...noPartner.db,
    records: {
      ...noPartner.db.records,
      'account.move': noPartner.db.records['account.move'].map((m) => (m.id === noPartner.id ? { ...m, state: 'posted', name: forgedName, line_ids: forgedLines } : m)),
    },
  };
  assert.throws(() => applyDiff(noPartner.db, diffDb(noPartner.db, forgedPosted)), /partner is required/i);

  // Sync applyDiff succeeds for a valid self-billing post and does not mutate journal sequence counters.
  const b6Draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: p2Res.id,
    invoice_date: '2026-12-25',
    date: '2026-12-25',
    invoice_line_ids: [{ name: 'Sync item', qty: 1, price_unit: 75, account_id: expenseAcc, tax: 0 }],
  });
  const b6Posted = postMove(b6Draft.db, b6Draft.id);
  const synced = applyDiff(b6Draft.db, diffDb(b6Draft.db, b6Posted));
  assert.equal(read(synced, 'account.move', b6Draft.id).name, `SBILL${p2Pad}/2026/12/0002`);

  // Normal purchase journal numbering remains unchanged.
  const normalJournal = search(db, 'account.journal').find((j) => j.code === 'BILL');
  const norm = postBill(db, { partnerId: p1Res.id, date: '2026-12-06', journalId: normalJournal.id });
  assert.match(read(norm.db, 'account.move', norm.id).name, /^BILL\/2026\/\d{5}$/);
});

test('self-billing document titles in form subtitle, PrintDoc, PDF, and Send wizard mail templates', async () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendor = create(db, 'res.partner', { name: 'Self-Billing Supplier', supplier_rank: 1, email: 'supplier@example.com' });
  db = vendor.db;

  const sb = makeSelfBillingJournal(db, { code: 'SB', refund_sequence: true });
  db = sb.db;
  const normalBillJournal = search(db, 'account.journal').find((j) => j.code === 'BILL');

  const billRes = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sb.id,
    partner_id: vendor.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Freelance Dev', qty: 1, price_unit: 500, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(billRes.db, billRes.id);
  const bill = read(db, 'account.move', billRes.id);

  const refundRes = creditNote(db, bill, { date: '2026-12-07', journal_id: sb.id });
  db = postMove(refundRes.db, refundRes.id);
  const refund = read(db, 'account.move', refundRes.id);

  // Normal bill stays Vendor Bill
  const normalBillRes = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: normalBillJournal.id,
    partner_id: vendor.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Supplies', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(normalBillRes.db, normalBillRes.id);
  const normalBill = read(db, 'account.move', normalBillRes.id);

  assert.equal(models['account.move'].form.subtitle(bill, db), 'Self Billing');
  assert.equal(models['account.move'].form.subtitle(refund, db), 'Self Billing Credit Note');
  assert.equal(models['account.move'].form.subtitle(normalBill, db), 'Vendor Bill');
  assert.equal(moveDocumentBaseTitle(bill, db), 'Self Billing');
  assert.equal(moveDocumentBaseTitle(refund, db), 'Self Billing Credit Note');
  assert.equal(moveDocumentTitle(bill, db), 'Self Billing');
  assert.equal(moveDocumentTitle(refund, db), 'Self Billing Credit Note');

  // FormView subtitle & PrintDoc DOM rendering
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { PrintDoc } = await import('./views/PrintDoc.jsx');
  const { FormView } = await import('./views/FormView.jsx');
  await initStore();
  await React.act(async () => commit(db));

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(FormView, {
      model: 'account.move',
      id: bill.id,
      leaf: { label: 'Vendor Bills', model: 'account.move', domain: (r) => r.move_type === 'in_invoice' },
      base: '#/accounting/bills',
      params: new URLSearchParams(),
    })));
    const subtitleEl = find(host, (n) => props(n)?.className === 'subtitle');
    assert.equal(textOf(subtitleEl), 'Self Billing');

    await React.act(async () => root.render(React.createElement(PrintDoc, { model: 'account.move', id: bill.id, preview: true })));
    assert.ok(textOf(host).includes(`Self Billing ${bill.name}`));

    await React.act(async () => root.render(React.createElement(PrintDoc, { model: 'account.move', id: refund.id, preview: true })));
    assert.ok(textOf(host).includes(`Self Billing Credit Note ${refund.name}`));
  } finally {
    await React.act(async () => root.unmount());
  }

  // Server PDF generation in English and Arabic
  const billPdfEn = inspectPdfText(await generateInvoicePdf(db, bill, { lang: 'en' }));
  assert.ok(billPdfEn.includes(`Self Billing ${bill.name}`));
  const refundPdfEn = inspectPdfText(await generateInvoicePdf(db, refund, { lang: 'en' }));
  assert.ok(refundPdfEn.includes(`Self Billing Credit Note ${refund.name}`));

  const billPdfAr = inspectPdfText(await generateInvoicePdf(db, bill, { lang: 'ar' }));
  assert.ok(billPdfAr.includes('الفوترة الذاتية'));
  const refundPdfAr = inspectPdfText(await generateInvoicePdf(db, refund, { lang: 'ar' }));
  assert.ok(refundPdfAr.includes('إشعار دائن للفوترة الذاتية'));

  // Send wizard & mail templates: self-billing bills & refunds use self-billing templates; normal bills still refused
  const billTpl = defaultInvoiceMailTemplate(db, bill);
  const refundTpl = defaultInvoiceMailTemplate(db, refund);
  assert.equal(billTpl.name, 'Self Billing: Sending');
  assert.equal(refundTpl.name, 'Self Billing Credit Note: Sending');

  const billWiz = sendMovesWizard(db, bill);
  assert.equal(billWiz.fields.find((f) => f.name === 'template_id').default, billTpl.id);
  assert.ok(billWiz.fields.find((f) => f.name === 'subject').default.includes(`Self Billing ${bill.name}`));

  const refundWiz = sendMovesWizard(db, refund);
  assert.equal(refundWiz.fields.find((f) => f.name === 'template_id').default, refundTpl.id);
  assert.ok(refundWiz.fields.find((f) => f.name === 'subject').default.includes(`Self Billing Credit Note ${refund.name}`));

  const sendBtn = models['account.move'].form.buttons.find((b) => b.label === 'Send');
  assert.equal(sendBtn.when(bill, db), true);
  assert.equal(sendBtn.when(refund, db), true);
  assert.equal(sendBtn.when(normalBill, db), false);
  assert.throws(() => sendMovesWizard(db, normalBill), /self-billing/i);

  const sendOut = runSendMoves(db, [bill.id, refund.id], { email: true, download: false, live: true });
  assert.equal(sendOut.emailPayloads[bill.id].template_id, billTpl.id);
  assert.equal(sendOut.emailPayloads[refund.id].template_id, refundTpl.id);
});

test('account.journal.invoice_template_pdf_report_id overrides company invoice report in PrintDoc, PDF, and Send wizard', async () => {
  let db = seed();
  // Enable ZATCA QR on company 1 so invoices vs invoices_without_payment produce an observable QR difference.
  db = write(db, 'res.company', 1, {
    vat: '300000000000003',
    invoice_qr: 'zatca',
    invoice_pdf_report_id: 'invoices',
  });
  const partner = create(db, 'res.partner', { name: 'Report Customer', customer_rank: 1, email: 'rc@example.com' });
  db = partner.db;
  const incomeAcc = accountId(db, '400000', 1);

  // Field metadata & visibility when > 1 layout exists vs <= 1 layout
  const jFields = models['account.journal'].fields;
  const reportField = jFields.invoice_template_pdf_report_id;
  assert.equal(reportField.label, 'Invoice report');
  assert.deepEqual(reportField.options, INVOICE_PDF_REPORTS);
  assert.equal(reportField.hideWhen(), false, 'Shown when more than one invoice PDF layout exists');

  const savedOptions = reportField.options;
  try {
    reportField.options = [['invoices', 'Invoices']];
    assert.equal(reportField.hideWhen(), true, 'Hidden when only one invoice PDF layout exists');
  } finally {
    reportField.options = savedOptions;
  }

  // Guard rejects invalid report values (including via sync.applyDiff)
  assert.throws(
    () => create(db, 'account.journal', { name: 'Bad Rpt', code: 'BRPT', type: 'sale', company_id: 1, default_account_id: incomeAcc, invoice_template_pdf_report_id: 'bogus_layout' }),
    /valid invoice report/i,
  );

  // Journal configured with invoices_without_payment overrides company default ('invoices')
  const jNoPayRes = create(db, 'account.journal', {
    name: 'No Payment QR Sales',
    code: 'SNPQ',
    type: 'sale',
    company_id: 1,
    default_account_id: incomeAcc,
    invoice_sequence_prefix: 'SNPQ/',
    invoice_sequence_next_number: 1,
    refund_sequence_prefix: 'RSNPQ/',
    refund_sequence_next_number: 1,
    invoice_template_pdf_report_id: 'invoices_without_payment',
  });
  db = jNoPayRes.db;

  const invNoPayRes = create(db, 'account.move', {
    move_type: 'out_invoice',
    journal_id: jNoPayRes.id,
    partner_id: partner.id,
    invoice_date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 200, account_id: incomeAcc, tax: 14 }],
  });
  db = postMove(invNoPayRes.db, invNoPayRes.id);
  const invNoPay = read(db, 'account.move', invNoPayRes.id);

  assert.equal(effectiveInvoicePdfReportId(db, invNoPay), 'invoices_without_payment');
  const sendSpec = sendMovesWizard(db, invNoPay);
  assert.equal(sendSpec.fields.find((f) => f.name === 'pdf_report_id').default, 'invoices_without_payment');
  assert.equal(sendSpec.fields.find((f) => f.name === 'attachments').default[0].pdf_report_id, 'invoices_without_payment');

  const noQrPdfText = inspectPdfText(await generateInvoicePdf(db, invNoPay, { lang: 'en' }));
  assert.ok(!noQrPdfText.includes('Scan to verify this invoice'), 'Journal report invoices_without_payment omits QR in PDF');

  // PrintDoc also omits QR when journal sets invoices_without_payment
  const { makeEl } = setupDom();
  globalThis.document.createElementNS = (_ns, tag) => makeEl(tag);
  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { initStore, commit } = await import('./store.js');
  const { PrintDoc } = await import('./views/PrintDoc.jsx');
  await initStore();
  await React.act(async () => commit(db));

  const host = makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  try {
    await React.act(async () => root.render(React.createElement(PrintDoc, { model: 'account.move', id: invNoPay.id, preview: true })));
    assert.equal(find(host, (n) => n.tagName?.toLowerCase() === 'svg'), null, 'PrintDoc omits QR SVG when journal report is invoices_without_payment');

    // Journal configured with 'invoices' overrides company default 'invoices_without_payment'
    let db2 = write(db, 'res.company', 1, { invoice_pdf_report_id: 'invoices_without_payment' });
    db2 = write(db2, 'account.journal', jNoPayRes.id, { invoice_template_pdf_report_id: 'invoices' });
    assert.equal(effectiveInvoicePdfReportId(db2, invNoPay), 'invoices');
    const qrPdfText = inspectPdfText(await generateInvoicePdf(db2, invNoPay, { lang: 'en' }));
    assert.ok(qrPdfText.includes('Scan to verify this invoice'), 'Journal report invoices overrides company invoices_without_payment');
    await React.act(async () => commit(db2));
    await React.act(async () => root.render(React.createElement(PrintDoc, { model: 'account.move', id: invNoPay.id, preview: true })));
    assert.ok(find(host, (n) => n.tagName?.toLowerCase() === 'svg'), 'PrintDoc renders QR SVG when journal report overrides company');
  } finally {
    await React.act(async () => root.unmount());
  }
});

test('invoice_template_pdf_report_id is limited to sale and purchase journals and ignored on legacy journals', () => {
  const db = seed();
  const incomeAcc = accountId(db, '400000', 1);

  // Creating a non-invoice journal with a report is refused through the ORM...
  assert.throws(
    () => create(db, 'account.journal', {
      name: 'Misc Report', code: 'MRPT', type: 'general', company_id: 1,
      invoice_template_pdf_report_id: 'invoices',
    }),
    /only valid for sale and purchase journals/i,
  );

  // ...and through sync.applyDiff.
  const gen = create(db, 'account.journal', { name: 'Misc Plain', code: 'MRPT2', type: 'general', company_id: 1 });
  const forged = {
    ...gen.db,
    records: {
      ...gen.db.records,
      'account.journal': gen.db.records['account.journal'].map((j) => (j.id === gen.id ? { ...j, invoice_template_pdf_report_id: 'invoices_without_payment' } : j)),
    },
  };
  assert.throws(() => applyDiff(gen.db, diffDb(gen.db, forged)), /only valid for sale and purchase journals/i);

  // A configured sale journal honors its layout, then changing type away clears it.
  const saleRes = create(gen.db, 'account.journal', {
    name: 'Report Sales', code: 'RSLS', type: 'sale', company_id: 1, default_account_id: incomeAcc,
    invoice_template_pdf_report_id: 'invoices_without_payment',
  });
  assert.equal(effectiveInvoicePdfReportId(saleRes.db, { id: 9000, move_type: 'out_invoice', journal_id: saleRes.id, company_id: 1 }), 'invoices_without_payment');
  const general = write(saleRes.db, 'account.journal', saleRes.id, { type: 'general' });
  const moved = read(general, 'account.journal', saleRes.id);
  assert.equal(moved.type, 'general');
  assert.equal(moved.invoice_template_pdf_report_id, null);

  // A legacy non-invoice journal that still carries the field is ignored by the resolver.
  const company = write(general, 'res.company', 1, { invoice_pdf_report_id: 'invoices' });
  const partner = create(company, 'res.partner', { name: 'Legacy Customer', customer_rank: 1 });
  const withLegacy = {
    ...partner.db,
    records: {
      ...partner.db.records,
      'account.journal': partner.db.records['account.journal'].map((j) => (j.id === gen.id ? { ...j, invoice_template_pdf_report_id: 'invoices_without_payment' } : j)),
    },
  };
  assert.equal(effectiveInvoicePdfReportId(withLegacy, { id: 9001, move_type: 'out_invoice', journal_id: gen.id, company_id: 1 }), 'invoices');
});

test('is_self_billing cannot be toggled once entries are posted, but posted legacy moves stay editable', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendorRes = create(db, 'res.partner', { name: 'Posted Vendor', supplier_rank: 1 });
  db = vendorRes.db;

  const postOne = (journalId) => {
    const created = create(db, 'account.move', {
      move_type: 'in_invoice',
      journal_id: journalId,
      partner_id: vendorRes.id,
      invoice_date: '2026-12-06',
      date: '2026-12-06',
      invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
    });
    db = postMove(created.db, created.id);
    return created.id;
  };

  // Turning a purchase journal with a posted entry into a self-billing journal is refused.
  const plainRes = create(db, 'account.journal', {
    name: 'Empty Purchases', code: 'EPUR', type: 'purchase', company_id: 1, default_account_id: expenseAcc,
    invoice_sequence_prefix: 'EPUR/', invoice_sequence_next_number: 1,
  });
  // The same change on a journal nothing was posted in yet is allowed.
  assert.equal(read(write(plainRes.db, 'account.journal', plainRes.id, { is_self_billing: true }), 'account.journal', plainRes.id).is_self_billing, true);

  const normalRes = create(db, 'account.journal', {
    name: 'Normal Purchases', code: 'NPUR', type: 'purchase', company_id: 1, default_account_id: expenseAcc,
    invoice_sequence_prefix: 'NPUR/', invoice_sequence_next_number: 1,
  });
  db = normalRes.db;
  postOne(normalRes.id);
  assert.throws(
    () => write(db, 'account.journal', normalRes.id, { is_self_billing: true }),
    /Self Billing cannot change after entries are posted/i,
  );
  const forgedNormal = {
    ...db,
    records: {
      ...db.records,
      'account.journal': db.records['account.journal'].map((j) => (j.id === normalRes.id ? { ...j, is_self_billing: true } : j)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, forgedNormal)), /Self Billing cannot change after entries are posted/i);

  // Switching a self-billing journal with posted entries back is refused too.
  const sbRes = makeSelfBillingJournal(db, { code: 'SBPOST' });
  db = sbRes.db;
  postOne(sbRes.id);
  assert.throws(
    () => write(db, 'account.journal', sbRes.id, { is_self_billing: false }),
    /Self Billing cannot change after entries are posted/i,
  );
  // Only the flag is frozen: unrelated edits of the same journal still apply.
  db = write(db, 'account.journal', sbRes.id, { name: 'Self Billing Bills (renamed)' });
  assert.equal(read(db, 'account.journal', sbRes.id).name, 'Self Billing Bills (renamed)');

  // Legacy data: a posted move without a partner on a now self-billing journal remains editable.
  const legacyId = postOne(normalRes.id);
  const legacy = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === legacyId ? { ...m, journal_id: sbRes.id, partner_id: null } : m)),
    },
  };
  const edited = {
    ...legacy,
    records: {
      ...legacy.records,
      'account.move': legacy.records['account.move'].map((m) => (m.id === legacyId ? { ...m, ref: 'legacy edit' } : m)),
    },
  };
  const out = applyDiff(legacy, diffDb(legacy, edited));
  assert.equal(read(out, 'account.move', legacyId).ref, 'legacy edit');
});

test('concurrent self-billing posts from one snapshot are rebased to distinct partner sequences', () => {
  let base = seed();
  const expenseAcc = accountId(base, '600000', 1);
  const vendor = create(base, 'res.partner', { name: 'Concurrent Vendor', supplier_rank: 1 });
  base = vendor.db;
  const sbRes = makeSelfBillingJournal(base, { code: 'SBILL' });
  base = sbRes.db;
  const draftMove = (db, price) => create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: vendor.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: price, account_id: expenseAcc, tax: 0 }],
  });
  const a = draftMove(base, 100);
  const b = draftMove(a.db, 200);
  base = applyDiff(base, diffDb(base, b.db), {});

  const alice = postMove(base, a.id);
  const bob = postMove(base, b.id);
  const prefix = `SBILL${String(vendor.id).padStart(5, '0')}/2026/12/`;
  assert.equal(read(alice, 'account.move', a.id).name, `${prefix}0001`);
  assert.equal(read(bob, 'account.move', b.id).name, `${prefix}0001`);

  let server = applyDiff(base, diffDb(base, alice), {});
  server = applyDiff(server, diffDb(base, bob), {});

  const aPosted = read(server, 'account.move', a.id);
  const bPosted = read(server, 'account.move', b.id);
  assert.equal(aPosted.name, `${prefix}0001`);
  assert.equal(bPosted.name, `${prefix}0002`);
  const names = search(server, 'account.move')
    .filter((m) => m.state === 'posted' && m.journal_id === sbRes.id)
    .map((m) => m.name);
  assert.deepEqual([...new Set(names)].sort(), [`${prefix}0001`, `${prefix}0002`]);
  assert.ok(bPosted.line_ids.some((line) => line.name === bPosted.name), 'counterpart line name follows the rebased number');
  assert.ok(bPosted.line_ids.every((line) => line.name !== `${prefix}0001`), 'no line keeps the colliding number');
});

test('migration 94 seeds self-billing mail templates and Arabic translations exist for new labels/messages', () => {
  const db = seed();
  assert.equal(SCHEMA_VERSION, 100);
  const pre94 = {
    ...db,
    schema_version: 93,
    records: {
      ...db.records,
      'mail.template': (db.records['mail.template'] ?? []).filter(
        (t) => !['self_billing_invoice_sending', 'self_billing_credit_note_sending'].includes(t.code),
      ),
    },
  };
  const migrated = migrate(pre94, SCHEMA_VERSION);
  assert.equal(migrated.schema_version, 100);
  assert.ok(search(migrated, 'mail.template').some((t) => t.code === 'self_billing_invoice_sending'));
  assert.ok(search(migrated, 'mail.template').some((t) => t.code === 'self_billing_credit_note_sending'));
  assert.equal(migrate(migrated, SCHEMA_VERSION), migrated);

  const requiredArabic = [
    'Self Billing',
    'Self Billing Credit Note',
    'Draft Self Billing',
    'Cancelled Self Billing',
    'Draft Self Billing Credit Note',
    'Cancelled Self Billing Credit Note',
    'This journal is for self-billing invoices. Invoices will be created using a different sequence per partner.',
    'Self Billing is only valid for sale and purchase journals',
    'Self Billing cannot change after entries are posted in this journal',
    'Invoice report is only valid for sale and purchase journals',
    'A partner is required to compute the sequence number on a self-billing journal',
    'Invoice report',
    'Select a valid invoice report',
    'Self Billing: Sending',
    'Self Billing Credit Note: Sending',
  ];
  for (const label of requiredArabic) {
    const ar = translate(label, 'ar');
    assert.notEqual(ar, label, `Missing Arabic translation for: ${label}`);
    assert.match(ar, /[\u0600-\u06FF]/, `Expected Arabic characters for: ${label}`);
  }
});

test('a numbered self-billing bill keeps the commercial partner its number was issued for', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendorRes = create(db, 'res.partner', { name: 'Numbered Vendor', supplier_rank: 1 });
  db = vendorRes.db;
  const contactRes = create(db, 'res.partner', { name: 'Numbered Vendor Contact', parent_id: vendorRes.id, supplier_rank: 1 });
  db = contactRes.db;
  const otherRes = create(db, 'res.partner', { name: 'Other Numbered Vendor', supplier_rank: 1 });
  db = otherRes.db;

  const sbRes = makeSelfBillingJournal(db, { code: 'SBKEEP' });
  db = sbRes.db;
  const vendorPad = String(vendorRes.id).padStart(5, '0');

  const draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(draft.db, draft.id);
  const billId = draft.id;
  const issuedName = read(db, 'account.move', billId).name;
  assert.equal(issuedName, `SBKEEP${vendorPad}/2026/12/0001`);

  // Moving a posted bill or a numbered draft/cancelled bill to another commercial partner (or dropping its partner) is refused.
  assert.throws(
    () => write(db, 'account.move', billId, { partner_id: otherRes.id }),
    /Posted entries cannot be edited/,
  );
  const postedResetWithOther = {
    ...db,
    records: {
      ...db.records,
      'account.move': db.records['account.move'].map((m) => (m.id === billId ? { ...m, state: 'draft', partner_id: otherRes.id } : m)),
    },
  };
  assert.throws(() => applyDiff(db, diffDb(db, postedResetWithOther)), /cannot change partner once its number is issued/i);

  // Resetting the unpaid bill to draft keeps its issued number, so the partner it was numbered with is frozen.
  const drafted = resetMove(db, billId).db;
  assert.equal(read(drafted, 'account.move', billId).name, issuedName);

  // Moving the bill to another commercial partner is refused by the ORM, and dropping the partner is refused too.
  assert.throws(
    () => write(drafted, 'account.move', billId, { partner_id: otherRes.id }),
    /cannot change partner once its number is issued/i,
  );
  assert.throws(
    () => write(drafted, 'account.move', billId, { partner_id: null }),
    /cannot change partner once its number is issued/i,
  );

  // Cancelling the numbered draft still keeps its number and still freezes its commercial partner.
  const cancelled = write(drafted, 'account.move', billId, { state: 'cancel' });
  assert.throws(
    () => write(cancelled, 'account.move', billId, { partner_id: otherRes.id }),
    /cannot change partner once its number is issued/i,
  );

  // The same rule is diff-verifiable: sync.applyDiff refuses a renumbered-to-another-vendor change set.
  const repartnered = {
    ...drafted,
    records: {
      ...drafted.records,
      'account.move': drafted.records['account.move'].map((m) => (m.id === billId ? { ...m, partner_id: otherRes.id } : m)),
    },
  };
  assert.throws(() => applyDiff(drafted, diffDb(drafted, repartnered)), /cannot change partner once its number is issued/i);

  // A contact of the same commercial partner shares the sequence, so the bill may move within it and keep its number.
  const contactEdit = write(drafted, 'account.move', billId, { partner_id: contactRes.id });
  assert.equal(read(contactEdit, 'account.move', billId).partner_id, contactRes.id);
  const reposted = postMove(contactEdit, billId);
  assert.equal(read(reposted, 'account.move', billId).name, issuedName);

  // Unrelated edits of a bill that still carries its number stay allowed, and re-issue the same bill under its partner.
  const refEdit = write(drafted, 'account.move', billId, { ref: 'corrected reference' });
  assert.equal(read(refEdit, 'account.move', billId).ref, 'corrected reference');
  assert.equal(read(postMove(refEdit, billId), 'account.move', billId).name, issuedName);

  // The refusal is translated for Arabic users.
  const ar = translate('A self-billing bill cannot change partner once its number is issued', 'ar');
  assert.notEqual(ar, 'A self-billing bill cannot change partner once its number is issued');
  assert.match(ar, /[\u0600-\u06FF]/);
});

test('a self-billing bill posted together with a journal code update is numbered with the new code', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendorRes = create(db, 'res.partner', { name: 'Code Change Vendor', supplier_rank: 1 });
  db = vendorRes.db;
  const sbRes = makeSelfBillingJournal(db, { code: 'SBRP' });
  db = sbRes.db;
  const base = sbRes.db;
  const vendorPad = String(vendorRes.id).padStart(5, '0');

  const postBill = (journalId) => {
    const created = create(db, 'account.move', {
      move_type: 'in_invoice',
      journal_id: journalId,
      partner_id: vendorRes.id,
      invoice_date: '2026-12-06',
      date: '2026-12-06',
      invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
    });
    db = postMove(created.db, created.id);
    return created.id;
  };

  // Two drafts exist on the base snapshot; another client posts one with the old code, while this client
  // renames the journal code and posts the other bill in one change set.
  const serverDraft = create(base, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Server Service', qty: 1, price_unit: 50, account_id: expenseAcc, tax: 0 }],
  });
  const billRes = create(serverDraft.db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  const snapshot = billRes.db;
  const serverDb = postMove(snapshot, serverDraft.id);
  assert.equal(read(serverDb, 'account.move', serverDraft.id).name, `SBRP${vendorPad}/2026/12/0001`);

  let client = write(snapshot, 'account.journal', sbRes.id, { code: 'SBNEW' });
  client = postMove(client, billRes.id);
  assert.equal(read(client, 'account.move', billRes.id).name, `SBNEW${vendorPad}/2026/12/0001`);

  const synced = applyDiff(serverDb, diffDb(snapshot, client));
  assert.equal(read(synced, 'account.journal', sbRes.id).code, 'SBNEW');
  const syncedBill = read(synced, 'account.move', billRes.id);
  assert.equal(syncedBill.name, `SBNEW${vendorPad}/2026/12/0001`);
  assert.ok(
    syncedBill.line_ids.some((line) => line.name === `SBNEW${vendorPad}/2026/12/0001`),
    'counterpart line name follows the new-code number',
  );

  // A later bill on the renamed journal continues the new-code sequence without colliding.
  db = synced;
  const afterSync = postBill(sbRes.id);
  assert.equal(read(db, 'account.move', afterSync).name, `SBNEW${vendorPad}/2026/12/0002`);

  // Validation still rejects disallowed journal flag changes: turning a journal with posted entries into a
  // self-billing journal is refused even when the same change set posts another bill on it.
  const plainRes = create(db, 'account.journal', {
    name: 'Flag Flip Purchases', code: 'FLIP', type: 'purchase', company_id: 1, default_account_id: expenseAcc,
    invoice_sequence_prefix: 'FLIP/', invoice_sequence_next_number: 1,
  });
  db = plainRes.db;
  postBill(plainRes.id);
  // The flag flip is forged here: the ORM already refuses it once entries are posted in the journal.
  const flagged = {
    ...db,
    records: {
      ...db.records,
      'account.journal': db.records['account.journal'].map((j) => (j.id === plainRes.id ? { ...j, is_self_billing: true } : j)),
    },
  };
  const flipBillRes = create(flagged, 'account.move', {
    move_type: 'in_invoice',
    journal_id: plainRes.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  const flipper = postMove(flipBillRes.db, flipBillRes.id);
  assert.throws(
    () => applyDiff(db, diffDb(db, flipper)),
    /Self Billing cannot change after entries are posted/i,
  );
});

test('contact moving to another company after numbering keeps partner freeze anchored to the issued number', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);

  const origCoRes = create(db, 'res.partner', { name: 'Original Co', is_company: true, supplier_rank: 1 });
  const movedContactRes = create(origCoRes.db, 'res.partner', { name: 'Moved Contact', parent_id: origCoRes.id, supplier_rank: 1 });
  const origOtherContactRes = create(movedContactRes.db, 'res.partner', { name: 'Original Co Other Contact', parent_id: origCoRes.id, supplier_rank: 1 });
  const newCoRes = create(origOtherContactRes.db, 'res.partner', { name: 'New Co', is_company: true, supplier_rank: 1 });
  const newCoContactRes = create(newCoRes.db, 'res.partner', { name: 'New Co Contact', parent_id: newCoRes.id, supplier_rank: 1 });
  db = newCoContactRes.db;

  const sbRes = makeSelfBillingJournal(db, { code: 'SBMOVE' });
  db = sbRes.db;
  const origCoPad = String(origCoRes.id).padStart(5, '0');

  const draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: movedContactRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Consulting', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(draft.db, draft.id);
  const billId = draft.id;
  const issuedName = read(db, 'account.move', billId).name;
  assert.equal(issuedName, `SBMOVE${origCoPad}/2026/12/0001`);

  // The contact moves to New Co after the bill was numbered for Original Co.
  db = write(db, 'res.partner', movedContactRes.id, { parent_id: newCoRes.id });

  // Reset the bill to draft; its number still belongs to Original Co.
  const drafted = resetMove(db, billId).db;
  assert.equal(read(drafted, 'account.move', billId).name, issuedName);

  // Switching to New Co or another contact at New Co is refused (both via ORM and via diffDb + applyDiff).
  assert.throws(
    () => write(drafted, 'account.move', billId, { partner_id: newCoRes.id }),
    /cannot change partner once its number is issued/i,
  );
  assert.throws(
    () => write(drafted, 'account.move', billId, { partner_id: newCoContactRes.id }),
    /cannot change partner once its number is issued/i,
  );
  const forgedToNewCo = {
    ...drafted,
    records: {
      ...drafted.records,
      'account.move': drafted.records['account.move'].map((m) => (m.id === billId ? { ...m, partner_id: newCoContactRes.id } : m)),
    },
  };
  assert.throws(
    () => applyDiff(drafted, diffDb(drafted, forgedToNewCo)),
    /cannot change partner once its number is issued/i,
  );

  // Switching to another contact of the originally numbered company (Original Co) is allowed via ORM and diffDb + applyDiff.
  const ormSwitched = write(drafted, 'account.move', billId, { partner_id: origOtherContactRes.id });
  assert.equal(read(ormSwitched, 'account.move', billId).partner_id, origOtherContactRes.id);

  const syncedSwitched = applyDiff(drafted, diffDb(drafted, ormSwitched));
  assert.equal(read(syncedSwitched, 'account.move', billId).partner_id, origOtherContactRes.id);

  // Once switched back to Original Co's contact, switching to the moved contact (now at New Co) is refused too.
  assert.throws(
    () => write(syncedSwitched, 'account.move', billId, { partner_id: movedContactRes.id }),
    /cannot change partner once its number is issued/i,
  );

  const reposted = postMove(syncedSwitched, billId);
  assert.equal(read(reposted, 'account.move', billId).name, issuedName);
});

test('shared self-billing journal isolates numbering per company for default and override-regex sequences', () => {
  let db = seed();
  const comp2Res = createCompany(db, { name: 'Self-Billing Branch' });
  db = comp2Res.db;
  const vendorRes = create(db, 'res.partner', { name: 'Shared Self-Bill Vendor', supplier_rank: 1, company_id: null });
  db = vendorRes.db;

  const exp1 = accountId(db, '600000', 1);
  const exp2 = accountId(db, '600000', comp2Res.id);
  const sharedExpRes = create(db, 'account.account', { code: '600999', name: 'Shared Self-Bill Expense', account_type: 'expense', company_id: null });
  db = sharedExpRes.db;
  const vendorPad = String(vendorRes.id).padStart(5, '0');

  const postBill = (currentDb, journalId, companyId, account) => {
    const created = create(currentDb, 'account.move', {
      move_type: 'in_invoice',
      company_id: companyId,
      journal_id: journalId,
      partner_id: vendorRes.id,
      invoice_date: '2026-12-06',
      date: '2026-12-06',
      invoice_line_ids: [{ name: 'Shared Service', qty: 1, price_unit: 100, account_id: account, tax: 0 }],
    });
    return { db: postMove(created.db, created.id), id: created.id };
  };

  // 1. Default self-billing sequence on a shared journal (company_id: null)
  const sharedJ = create(db, 'account.journal', {
    name: 'Shared Self Billing',
    code: 'SBSHR',
    type: 'purchase',
    company_id: null,
    default_account_id: sharedExpRes.id,
    is_self_billing: true,
  });
  db = sharedJ.db;

  const c1b1 = postBill(db, sharedJ.id, 1, exp1);
  db = c1b1.db;
  const c1b2 = postBill(db, sharedJ.id, 1, exp1);
  db = c1b2.db;
  assert.equal(read(db, 'account.move', c1b1.id).name, `SBSHR${vendorPad}/2026/12/0001`);
  assert.equal(read(db, 'account.move', c1b2.id).name, `SBSHR${vendorPad}/2026/12/0002`);

  // Company 2 starts at 0001 for the same commercial partner on the same shared journal.
  const c2b1 = postBill(db, sharedJ.id, comp2Res.id, exp2);
  db = c2b1.db;
  const c2b2 = postBill(db, sharedJ.id, comp2Res.id, exp2);
  db = c2b2.db;
  assert.equal(read(db, 'account.move', c2b1.id).name, `SBSHR${vendorPad}/2026/12/0001`);
  assert.equal(read(db, 'account.move', c2b2.id).name, `SBSHR${vendorPad}/2026/12/0002`);

  // 2. Override-regex path on a shared journal also isolates both scan and collision check by company.
  const sharedOverrideJ = create(db, 'account.journal', {
    name: 'Shared Override Self Billing',
    code: 'SBSHRO',
    type: 'purchase',
    company_id: null,
    default_account_id: sharedExpRes.id,
    is_self_billing: true,
    sequence_override_regex: String.raw`^(?P<prefix>.*?)(?P<year>\d{4})/(?P<seq>\d+)$`,
  });
  db = sharedOverrideJ.db;

  const oc1b1 = postBill(db, sharedOverrideJ.id, 1, exp1);
  db = oc1b1.db;
  const oc1b2 = postBill(db, sharedOverrideJ.id, 1, exp1);
  db = oc1b2.db;
  assert.equal(read(db, 'account.move', oc1b1.id).name, `SBSHRO${vendorPad}/2026/0001`);
  assert.equal(read(db, 'account.move', oc1b2.id).name, `SBSHRO${vendorPad}/2026/0002`);

  const oc2b1 = postBill(db, sharedOverrideJ.id, comp2Res.id, exp2);
  db = oc2b1.db;
  const oc2b2 = postBill(db, sharedOverrideJ.id, comp2Res.id, exp2);
  db = oc2b2.db;
  assert.equal(read(db, 'account.move', oc2b1.id).name, `SBSHRO${vendorPad}/2026/0001`);
  assert.equal(read(db, 'account.move', oc2b2.id).name, `SBSHRO${vendorPad}/2026/0002`);
});

test('self-billing journal with year-only or sequence-only override regex posts the first bill of a new partner bucket', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const p1Res = create(db, 'res.partner', { name: 'Year Regex Vendor 1', supplier_rank: 1 });
  const p2Res = create(p1Res.db, 'res.partner', { name: 'Year Regex Vendor 2', supplier_rank: 1 });
  db = p2Res.db;
  const p1Pad = String(p1Res.id).padStart(5, '0');
  const p2Pad = String(p2Res.id).padStart(5, '0');

  const yearOnlyRes = create(db, 'account.journal', {
    name: 'Year-Only Self Billing',
    code: 'SBYR',
    type: 'purchase',
    company_id: 1,
    default_account_id: expenseAcc,
    is_self_billing: true,
    refund_sequence: true,
    sequence_override_regex: String.raw`^(?P<prefix>.*?)(?P<year>\d{4})/(?P<seq>\d+)$`,
  });
  db = yearOnlyRes.db;

  const postBill = (currentDb, journalId, partnerId, date, moveType = 'in_invoice') => {
    const created = create(currentDb, 'account.move', {
      move_type: moveType,
      journal_id: journalId,
      partner_id: partnerId,
      invoice_date: date,
      date,
      invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
    });
    return { db: postMove(created.db, created.id), id: created.id };
  };

  // First bill of partner 1 bucket posts cleanly in year-only shape.
  const b1 = postBill(db, yearOnlyRes.id, p1Res.id, '2026-12-06');
  db = b1.db;
  assert.equal(read(db, 'account.move', b1.id).name, `SBYR${p1Pad}/2026/0001`);

  // Second bill in a different month of the same year increments within the year bucket.
  const b2 = postBill(db, yearOnlyRes.id, p1Res.id, '2026-05-15');
  db = b2.db;
  assert.equal(read(db, 'account.move', b2.id).name, `SBYR${p1Pad}/2026/0002`);

  // New year resets partner 1 sequence to 0001.
  const b3 = postBill(db, yearOnlyRes.id, p1Res.id, '2027-01-10');
  db = b3.db;
  assert.equal(read(db, 'account.move', b3.id).name, `SBYR${p1Pad}/2027/0001`);

  // New partner bucket also posts its first bill cleanly.
  const b4 = postBill(db, yearOnlyRes.id, p2Res.id, '2026-12-08');
  db = b4.db;
  assert.equal(read(db, 'account.move', b4.id).name, `SBYR${p2Pad}/2026/0001`);

  // Sequence-only override regex (no year, no month) also posts the first bill cleanly.
  const seqOnlyRes = create(db, 'account.journal', {
    name: 'Seq-Only Self Billing',
    code: 'SBSQ',
    type: 'purchase',
    company_id: 1,
    default_account_id: expenseAcc,
    is_self_billing: true,
    sequence_override_regex: String.raw`^(?P<prefix>[^/]+)/(?P<seq>\d+)$`,
  });
  db = seqOnlyRes.db;
  const s1 = postBill(db, seqOnlyRes.id, p1Res.id, '2026-12-06');
  db = s1.db;
  const s2 = postBill(db, seqOnlyRes.id, p1Res.id, '2027-01-06');
  db = s2.db;
  assert.equal(read(db, 'account.move', s1.id).name, `SBSQ${p1Pad}/0001`);
  assert.equal(read(db, 'account.move', s2.id).name, `SBSQ${p1Pad}/0002`);
});

test('a numbered self-billing bill reset to draft cannot change journal while its number is issued', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendorRes = create(db, 'res.partner', { name: 'Journal Lock Vendor', supplier_rank: 1 });
  db = vendorRes.db;

  const sb1Res = makeSelfBillingJournal(db, { code: 'SBJ1' });
  const sb2Res = makeSelfBillingJournal(sb1Res.db, { code: 'SBJ2' });
  const normalBillJournal = search(sb2Res.db, 'account.journal').find((j) => j.code === 'BILL');
  db = sb2Res.db;

  const draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sb1Res.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = draft.db;
  // An unnumbered draft may still switch journals freely, and journal_id is editable.
  assert.equal(models['account.move'].fields.journal_id.readonly(read(db, 'account.move', draft.id), db), false);

  db = postMove(db, draft.id);
  const issuedName = read(db, 'account.move', draft.id).name;

  // Reset to draft keeps the issued name and locks journal_id in UI, ORM, and sync.applyDiff.
  const drafted = resetMove(db, draft.id).db;
  const draftedMove = read(drafted, 'account.move', draft.id);
  assert.equal(draftedMove.name, issuedName);
  assert.equal(models['account.move'].fields.journal_id.readonly(draftedMove, drafted), true);

  for (const targetJournalId of [normalBillJournal.id, sb2Res.id]) {
    assert.throws(
      () => write(drafted, 'account.move', draft.id, { journal_id: targetJournalId }),
      /cannot change journal once its number is issued/i,
    );
    const forged = {
      ...drafted,
      records: {
        ...drafted.records,
        'account.move': drafted.records['account.move'].map((m) => (m.id === draft.id ? { ...m, journal_id: targetJournalId } : m)),
      },
    };
    assert.throws(
      () => applyDiff(drafted, diffDb(drafted, forged)),
      /cannot change journal once its number is issued/i,
    );
  }

  // A numbered normal bill reset to draft cannot switch onto a self-billing journal either.
  const normBill = create(drafted, 'account.move', {
    move_type: 'in_invoice',
    journal_id: normalBillJournal.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Normal Service', qty: 1, price_unit: 50, account_id: expenseAcc, tax: 0 }],
  });
  const normDrafted = resetMove(postMove(normBill.db, normBill.id), normBill.id).db;
  assert.throws(
    () => write(normDrafted, 'account.move', normBill.id, { journal_id: sb1Res.id }),
    /cannot change journal once its number is issued/i,
  );
  const forgedNorm = {
    ...normDrafted,
    records: {
      ...normDrafted.records,
      'account.move': normDrafted.records['account.move'].map((m) => (m.id === normBill.id ? { ...m, journal_id: sb1Res.id } : m)),
    },
  };
  assert.throws(
    () => applyDiff(normDrafted, diffDb(normDrafted, forgedNorm)),
    /cannot change journal once its number is issued/i,
  );

  // Reposting on the original self-billing journal keeps its issued number.
  const reposted = postMove(drafted, draft.id);
  assert.equal(read(reposted, 'account.move', draft.id).name, issuedName);

  // Arabic translation exists for the journal lock message.
  const ar = translate('A self-billing bill cannot change journal once its number is issued', 'ar');
  assert.notEqual(ar, 'A self-billing bill cannot change journal once its number is issued');
  assert.match(ar, /[\u0600-\u06FF]/);
});

test('editing journal code to overlap issued partner digits does not weaken self-billing partner freeze', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);

  // Create partners whose IDs overlap when journal code shifts by a leading digit:
  // SB + 123456 === SB1 + 23456 === SB123456, and S1 + 123456 === S + 1123456 === S1123456.
  db = { ...db, seq: { ...db.seq, 'res.partner': 23455 } };
  const p23456Res = create(db, 'res.partner', { name: 'Vendor 23456', supplier_rank: 1 });
  db = { ...p23456Res.db, seq: { ...p23456Res.db.seq, 'res.partner': 123455 } };
  const p123456Res = create(db, 'res.partner', { name: 'Vendor 123456', supplier_rank: 1 });
  const p123456ContactRes = create(p123456Res.db, 'res.partner', { name: 'Vendor 123456 Contact', parent_id: p123456Res.id, supplier_rank: 1 });
  db = { ...p123456ContactRes.db, seq: { ...p123456ContactRes.db.seq, 'res.partner': 1123455 } };
  const p1123456Res = create(db, 'res.partner', { name: 'Vendor 1123456', supplier_rank: 1 });
  db = p1123456Res.db;

  assert.equal(p23456Res.id, 23456);
  assert.equal(p123456Res.id, 123456);
  assert.equal(p1123456Res.id, 1123456);

  // 1. Journal code SB -> SB1 while retained name starts with SB123456/
  const sbRes = makeSelfBillingJournal(db, { code: 'SB' });
  db = sbRes.db;
  const b1Draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: p123456Res.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(b1Draft.db, b1Draft.id);
  const issued1 = read(db, 'account.move', b1Draft.id).name;
  assert.equal(issued1, 'SB123456/2026/12/0001');

  db = write(db, 'account.journal', sbRes.id, { code: 'SB1' });
  const drafted1 = resetMove(db, b1Draft.id).db;

  assert.throws(
    () => write(drafted1, 'account.move', b1Draft.id, { partner_id: p23456Res.id }),
    /cannot change partner once its number is issued/i,
  );
  const forged1 = {
    ...drafted1,
    records: {
      ...drafted1.records,
      'account.move': drafted1.records['account.move'].map((m) => (m.id === b1Draft.id ? { ...m, partner_id: p23456Res.id } : m)),
    },
  };
  assert.throws(
    () => applyDiff(drafted1, diffDb(drafted1, forged1)),
    /cannot change partner once its number is issued/i,
  );

  // A contact of the actually issued partner 123456 is still permitted via ORM and diffDb + applyDiff.
  const contactEdit = write(drafted1, 'account.move', b1Draft.id, { partner_id: p123456ContactRes.id });
  assert.equal(read(applyDiff(drafted1, diffDb(drafted1, contactEdit)), 'account.move', b1Draft.id).partner_id, p123456ContactRes.id);

  // 2. Journal code S1 -> S while retained name starts with S1123456/
  const s1Res = makeSelfBillingJournal(drafted1, { code: 'S1' });
  const b2Draft = create(s1Res.db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: s1Res.id,
    partner_id: p123456Res.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service 2', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  let db2 = postMove(b2Draft.db, b2Draft.id);
  assert.equal(read(db2, 'account.move', b2Draft.id).name, 'S1123456/2026/12/0001');
  db2 = write(db2, 'account.journal', s1Res.id, { code: 'S' });
  const drafted2 = resetMove(db2, b2Draft.id).db;

  assert.throws(
    () => write(drafted2, 'account.move', b2Draft.id, { partner_id: p1123456Res.id }),
    /cannot change partner once its number is issued/i,
  );
  const forged2 = {
    ...drafted2,
    records: {
      ...drafted2.records,
      'account.move': drafted2.records['account.move'].map((m) => (m.id === b2Draft.id ? { ...m, partner_id: p1123456Res.id } : m)),
    },
  };
  assert.throws(
    () => applyDiff(drafted2, diffDb(drafted2, forged2)),
    /cannot change partner once its number is issued/i,
  );
});

test('duplicating a posted self-billing bill keeps journal_id', () => {
  let db = seed();
  const expenseAcc = accountId(db, '600000', 1);
  const vendorRes = create(db, 'res.partner', { name: 'Dup Self-Bill Vendor', supplier_rank: 1 });
  db = vendorRes.db;
  const sbRes = makeSelfBillingJournal(db, { code: 'SBDUP' });
  db = sbRes.db;

  const draft = create(db, 'account.move', {
    move_type: 'in_invoice',
    journal_id: sbRes.id,
    partner_id: vendorRes.id,
    invoice_date: '2026-12-06',
    date: '2026-12-06',
    invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, account_id: expenseAcc, tax: 0 }],
  });
  db = postMove(draft.db, draft.id);
  const bill = read(db, 'account.move', draft.id);

  const dup = duplicateValues('account.move', bill, db);
  assert.equal(dup.journal_id, sbRes.id);
});
