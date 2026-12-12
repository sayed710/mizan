// Report PDF export: the route, the company scoping, the Arabic rendering, the repeated table header
// and the annual report email with its PDF attachment.
import '../src/models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { inflateSync } from 'node:zlib';
import { postEntry } from '../src/models/ledger.js';
import { accountingCompany } from '../src/test-support/accounting-company.js';
import { diffDb } from '../src/sync.js';
import { create, search, write } from '../src/orm.js';
import { createReportSnapshot, structuredSnapshotLines } from '../src/models/reportSnapshots.js';
import { seed } from '../src/seed.js';
import { postMove } from '../src/models/accounting.js';
import { compareConfigurableReport, configurableReport } from '../src/models/configurableReports.js';
import { findStatementReport } from '../src/models/statementReports.js';
import { formatCurrency, findCompanyCurrencyRecord } from '../src/money.js';
import { annualReportSendWizard, runAnnualReportSend } from '../src/models/auditreport.js';
import { buildReportTable, REPORT_PDF_KINDS } from './reportTables.js';
import { renderReportPdf, reportColumnLayout, reportColumnSlots, reportMaxValueColumns } from './reportPdf.js';
import { CONTENT_W, MARGIN_X, PAGE_W, createPdfBuilder } from './pdfKit.js';
import { sendDocument } from './mail.js';
import { startServer as spawnTestServer } from './test-server.js';

/** The payload a report page sends for its PDF export. */
const pdfPayload = (source) => {
  const start = source.indexOf('downloadReportPdf({');
  assert.ok(start >= 0, 'the page sends a PDF payload');
  return source.slice(start, start + 1400);
};

const PASSWORD = 'report-pdf-admin-pw';
const FROM = '2020-01-01';
const TO = '2030-12-31';

/** Decode one PDF literal string, including the UTF-16 form the marked content uses for non-Latin text. */
function decodePdfString(value) {
  const bytes = [];
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch !== '\\') {
      bytes.push(ch.charCodeAt(0));
      continue;
    }
    const next = value[i + 1];
    const escapes = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
    if (escapes[next]) {
      bytes.push(...Buffer.from(escapes[next], 'latin1'));
      i += 1;
      continue;
    }
    if (next === '\\' || next === '(' || next === ')') {
      bytes.push(next.charCodeAt(0));
      i += 1;
      continue;
    }
    const octal = /^[0-7]{1,3}/.exec(value.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += octal[0].length;
      continue;
    }
    i += 1;
  }
  const buffer = Buffer.from(bytes);
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
    return buffer.subarray(2).swap16().toString('utf16le');
  }
  return buffer.toString('latin1');
}

/** Decode one /ActualText literal or hex token from a PDF content stream. */
function decodeActualText(value) {
  if (value.startsWith('(')) return decodePdfString(value.slice(1, -1));
  const hex = value.slice(1, -1).replace(/\s+/g, '');
  const bytes = Buffer.from(hex, 'hex');
  return bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff
    ? bytes.subarray(2).swap16().toString('utf16le')
    : bytes.toString('latin1');
}

/** Positioned spans the PDF draws: each /Span carries its ActualText, page, x/y baseline and font size. */
function pdfSpans(buffer) {
  const raw = buffer.toString('latin1');
  const spans = [];
  let pageIndex = 0;
  for (const m of raw.matchAll(/(\d+)\s+0\s+obj\b([\s\S]*?)endobj/g)) {
    const body = m[2];
    if (!body.includes('stream\n') || !body.includes('\nendstream')) continue;
    const objStart = buffer.indexOf(Buffer.from(m[0].slice(0, 40), 'latin1'));
    const rawStart = buffer.indexOf(Buffer.from('stream\n', 'latin1'), objStart) + 7;
    const rawEnd = buffer.indexOf(Buffer.from('\nendstream', 'latin1'), rawStart);
    if (rawStart < 7 || rawEnd < 0) continue;
    let data = buffer.subarray(rawStart, rawEnd);
    if (body.includes('/FlateDecode')) {
      try {
        data = inflateSync(data);
      } catch {
        continue;
      }
    }
    const text = data.toString('latin1');
    if (!text.includes('/ActualText')) continue;
    pageIndex += 1;
    for (const sm of text.matchAll(/\/Span\s*<<[\s\S]*?\/ActualText\s*(\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]*>)[\s\S]*?>>\s*BDC([\s\S]*?)EMC/g)) {
      const actual = decodeActualText(sm[1]);
      const ops = sm[2];
      const tm = /1\s+0\s+0\s+1\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+Tm/.exec(ops);
      const tf = /\/F\d+\s+([-+]?\d*\.?\d+)\s+Tf/.exec(ops);
      spans.push({
        page: pageIndex,
        text: actual,
        x: tm ? Number(tm[1]) : 0,
        y: tm ? Number(tm[2]) : 0,
        size: tf ? Number(tf[1]) : 9,
      });
    }
  }
  return spans;
}

/** The text the PDF shows: every drawn span carries its characters as the marked-content actual text. */
const pdfText = (buffer) => pdfSpans(buffer).map((span) => span.text);

/** Measure the rendered width of `text` at `size` using the shared PDF font metrics. */
function measureSpanWidth(pdf, text, size) {
  if (typeof pdf.measureText === 'function') return pdf.measureText(text, size, false);
  let lo = 0;
  let hi = Math.max(10, text.length * size * 1.5);
  while (hi - lo > 0.25) {
    const mid = (lo + hi) / 2;
    const lines = pdf.wrapText(text, mid, size, false);
    if (lines.length === 1 && lines[0] === text) hi = mid;
    else lo = mid;
  }
  return hi;
}

/** The number of pages the PDF holds. */
const pdfPages = (buffer) => (buffer.toString('latin1').match(/\/Type\s*\/Page[^s]/g) ?? []).length;

/** Render one report of the given database to PDF bytes. */
async function pdfOf(db, report, options = {}) {
  const table = buildReportTable(db, { report, from: FROM, to: TO, companyId: 1, ...options });
  const pdf = await renderReportPdf({
    title: table.title,
    subtitle: table.subtitle,
    filters: table.filters,
    columns: table.columns,
    rows: table.rows,
    company: table.company,
    lang: options.lang ?? 'en',
  });
  return { pdf, table };
}

/** Minimal SMTP server accepting every message; resolves with what it received. */
function fakeSmtp() {
  const seen = [];
  const server = net.createServer((s) => {
    s.on('error', () => {});
    s.write('220 fake\r\n');
    let inData = false;
    let buf = '';
    s.on('data', (d) => {
      buf += d.toString();
      for (let i; (i = buf.indexOf('\r\n')) >= 0;) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            s.write('250 queued\r\n');
          } else seen.push(line);
          continue;
        }
        seen.push(line);
        if (line.startsWith('EHLO')) s.write('250 fake\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) s.write('250 ok\r\n');
        else if (line === 'DATA') {
          inData = true;
          s.write('354 go\r\n');
        } else if (line === 'QUIT') {
          s.write('221 bye\r\n');
          s.end();
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server,
    seen,
    cfg: { host: '127.0.0.1', port: server.address().port, from: 'erp@mizan.example' },
  })));
}

/** A client that keeps the session cookie and returns the raw body for a PDF answer. */
const client = (url) => {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'mizan', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    const type = res.headers.get('content-type') ?? '';
    const payload = type.includes('application/json')
      ? await res.json().catch(() => null)
      : Buffer.from(await res.arrayBuffer());
    return { status: res.status, type, body: payload, headers: res.headers };
  };
};

async function startServer(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mizan-report-pdf-'));
  try {
    const server = await spawnTestServer({
      env: {
        ...process.env,
        PORT: '0',
        MIZAN_DB: join(dir, 'db.sqlite'),
        MIZAN_ADMIN_PASSWORD: PASSWORD,
        ...env,
      },
    });
    return {
      url: server.url,
      stop: async () => {
        await server.stop();
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      },
    };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw err;
  }
}

test('the PDF route answers every report type with a real PDF', async () => {
  const { url, stop } = await startServer();
  try {
    const admin = client(url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const { body: db } = await admin('GET', '/api/db');
    const statement = findStatementReport(db, 'pnl', 1);
    const enabled = write(db, 'account.report', statement.id, { enable_snapshots: true });
    assert.equal((await admin('POST', '/api/diff', diffDb(db, enabled))).status, 200);
    const saved = createReportSnapshot(enabled, statement, [['Report Lines', 'Balance'], ['Revenue', 100]], { company_id: 1, companyIds: [1], date_from: FROM, date_to: TO }, { login: 'admin' });
    assert.equal((await admin('POST', '/api/diff', diffDb(enabled, saved.db))).status, 200);
    for (const report of REPORT_PDF_KINDS.filter((kind) => kind !== 'annualReport')) {
      const res = await admin('POST', '/api/report/pdf', { report, from: FROM, to: TO, company_id: 1, ...(report === 'snapshot' ? { snapshotId: saved.id } : {}) });
      assert.equal(res.status, 200, report);
      assert.equal(res.type, 'application/pdf', report);
      assert.ok(res.body.length > 1000, report);
      assert.ok(res.body.toString('latin1').startsWith('%PDF-1.4'), report);
      assert.match(res.headers.get('content-disposition') ?? '', /\.pdf/, report);
    }
    const unknown = await admin('POST', '/api/report/pdf', { report: 'nope' });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.body.error, 'Unknown report');
  } finally {
    await stop();
  }
});

test('the PDF route refuses a company the user may not work in', async () => {
  const { url, stop } = await startServer();
  try {
    const admin = client(url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const { body: db } = await admin('GET', '/api/db');
    const branch = create(db, 'res.company', { name: 'Branch', currency_id: db.records['res.company'][0].currency_id });
    assert.equal((await admin('POST', '/api/diff', diffDb(db, branch.db))).status, 200);
    assert.equal((await admin('POST', '/api/users', { login: 'clerk', name: 'Clerk', password: 'clerk-password', companies: '1' })).status, 201);

    const clerk = client(url);
    await clerk('POST', '/api/login', { login: 'clerk', password: 'clerk-password' });
    const foreign = await clerk('POST', '/api/report/pdf', { report: 'trial', from: FROM, to: TO, company_id: branch.id });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.error, 'No access to that company');
    const own = await clerk('POST', '/api/report/pdf', { report: 'trial', from: FROM, to: TO, company_id: 1 });
    assert.equal(own.status, 200);
    assert.equal(own.type, 'application/pdf');
  } finally {
    await stop();
  }
});

test('an Arabic report renders without throwing and shows Arabic labels', async () => {
  const db = seed();
  const { pdf } = await pdfOf(db, 'pnl', { lang: 'ar' });
  assert.ok(pdf.toString('latin1').startsWith('%PDF-1.4'));
  const text = pdfText(pdf);
  assert.ok(text.length > 0);
  assert.ok(text.some((part) => /[\u0600-\u06FF]/.test(part)), 'the Arabic report shows Arabic text');
});

test('the table header repeats on every page of a long general ledger', async () => {
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  for (let index = 0; index < 160; index += 1) {
    const created = create(db, 'account.move', {
      move_type: 'out_invoice',
      partner_id: partner.id,
      invoice_date: '2024-06-01',
      invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10 + index }],
    });
    db = postMove(created.db, created.id);
  }
  const { pdf } = await pdfOf(db, 'ledger');
  const pages = pdfPages(pdf);
  assert.ok(pages > 1, 'the long ledger spans several pages');
  const headers = pdfText(pdf).filter((part) => part === 'Account');
  assert.equal(headers.length, pages, 'the table header is drawn on every page');
});

test('the amounts in the PDF match the model totals of the Profit and Loss and the Balance Sheet', async () => {
  const db = seed();
  const currency = findCompanyCurrencyRecord(db, 1);
  for (const kind of ['pnl', 'balance']) {
    const statement = findStatementReport(db, kind, 1);
    assert.ok(statement, kind);
    const data = configurableReport(db, statement, { from: FROM, to: TO }, null, { companyId: 1 });
    const totals = data.rows.filter((row) => row.strong).map((row) => row.values?.[0]);
    assert.ok(totals.length, kind);
    const { pdf } = await pdfOf(db, kind);
    const text = pdfText(pdf);
    for (const total of totals) {
      assert.ok(text.includes(formatCurrency(total, currency)), `${kind}: ${formatCurrency(total, currency)}`);
    }
  }
});

test('the annual report Send wizard opens with the report PDF attached', () => {
  const db = seed();
  const report = create(db, 'audit.report', { title: 'Annual Report 2025', start_date: '2025-01-01', end_date: '2025-12-31' });
  const spec = annualReportSendWizard(report.db, report.db.records['audit.report'][0]);
  assert.equal(spec.title, 'Send');
  const attachment = spec.fields.find((field) => field.name === 'attachments').default[0];
  assert.equal(attachment.kind, 'annual_report_pdf');
  assert.equal(attachment.type, 'application/pdf');
  assert.match(attachment.name, /\.pdf$/);
  const recipient = create(report.db, 'res.partner', { name: 'Auditor', email: 'auditor@example.com' });
  const payload = runAnnualReportSend(recipient.db, recipient.db.records['audit.report'][0], {
    email: true,
    mail_partner_ids: [recipient.id],
    lang: 'en',
  });
  const sent = payload.emailPayloads[recipient.db.records['audit.report'][0].id];
  assert.deepEqual(sent.mail_partner_ids, [recipient.id]);
  assert.equal(sent.attachments[0].kind, 'annual_report_pdf');
  assert.ok(sent.subject.includes('Annual Report 2025'));
  assert.throws(() => runAnnualReportSend(recipient.db, recipient.db.records['audit.report'][0], { email: true, mail_partner_ids: [] }), /Select at least one recipient/);
});

test('the annual report is emailed with its PDF attached', async () => {
  const { server, seen, cfg } = await fakeSmtp();
  const started = await startServer({
    MIZAN_SMTP_HOST: cfg.host,
    MIZAN_SMTP_PORT: String(cfg.port),
    MIZAN_SMTP_FROM: cfg.from,
  });
  try {
    const admin = client(started.url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const { body: db } = await admin('GET', '/api/db');
    const partner = create(db, 'res.partner', { name: 'Auditor', email: 'auditor@example.com' });
    const report = create(partner.db, 'audit.report', { title: 'Annual Report 2024', start_date: '2024-01-01', end_date: '2024-12-31' });
    assert.equal((await admin('POST', '/api/diff', diffDb(db, report.db))).status, 200);
    const { body: fresh } = await admin('GET', '/api/db');
    const saved = fresh.records['audit.report'].find((record) => record.title === 'Annual Report 2024');
    assert.ok(saved, 'the annual report is stored');

    const sent = await admin('POST', '/api/mail/document', {
      model: 'audit.report',
      id: saved.id,
      send: {
        mail_partner_ids: [partner.id],
        lang: 'en',
        subject: 'Annual Report 2024',
        body: 'Please find the annual report attached.',
        attachments: [{ id: 'annual_report_pdf_1', kind: 'annual_report_pdf', name: 'annual-report.pdf', type: 'application/pdf' }],
      },
    });
    assert.equal(sent.status, 200);
    assert.ok(seen.some((line) => line.includes('RCPT TO:<auditor@example.com>')), 'the report went to the recipient');
    assert.ok(seen.some((line) => line.includes('annual-report.pdf')), 'the PDF is attached');
    assert.ok(seen.some((line) => line.includes('application/pdf')), 'the attachment is a PDF');

    const { body: after } = await admin('GET', '/api/db');
    const note = after.messages.find((message) => message.model === 'audit.report' && message.res_id === saved.id && /Sent by email to/.test(message.body));
    assert.ok(note, 'the send is noted on the report');
    assert.match(note.body, /Sent by email to auditor@example.com/);
    assert.ok(note.attachments?.some((attachment) => attachment.name === 'annual-report.pdf' && attachment.type === 'application/pdf'));
  } finally {
    await started.stop();
    server.close();
  }
});

// --- Qodo review findings: the report PDF export keeps the screen's filters, scope and layout ---

test('an annual report template the sender may not read is refused and its stored file is not sent', async () => {
  const { server, seen, cfg } = await fakeSmtp();
  try {
    const base = seed();
    const partner = create(base, 'res.partner', { name: 'Auditor', email: 'auditor@example.com' });
    const report = create(partner.db, 'audit.report', { title: 'Annual Report 2024', start_date: '2024-01-01', end_date: '2024-12-31' });
    const blob = 'b'.repeat(32);
    // A template of another company, with a file in the blob store.
    const template = { id: 4242, name: 'Other Tpl', model: 'audit.report', subject: 'Subject', body: 'Body', company_id: 2, attachments: [{ id: 1, name: 'terms.txt', file: { blob, name: 'terms.txt', type: 'text/plain' } }] };
    const db = { ...report.db, records: { ...report.db.records, 'mail.template': [...(report.db.records['mail.template'] ?? []), template] } };
    const blobs = { get: (id) => (id === blob ? { type: 'text/plain', data: Buffer.from('SECRET TERMS') } : undefined) };
    const send = {
      model: 'audit.report',
      id: report.id,
      send: {
        mail_partner_ids: [partner.id],
        template_id: template.id,
        subject: 'Annual Report',
        body: 'Please find the annual report attached.',
        attachments: [{ id: 'terms', kind: 'template', name: 'terms.txt', type: 'text/plain', blob }],
      },
    };
    const writeOptions = { author: 'Clerk', isAdmin: false, companies: new Set([1]) };
    // A sender who may not read the mail templates cannot use one.
    const denied = await sendDocument(cfg, db, { name: 'Clerk', isAdmin: false }, send, { blobs, readable: new Set(['audit.report', 'res.partner']), writeOptions });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error, 'No access to mail.template');
    // A template of another company is refused as well, even when the sender can view that other company.
    const foreign = await sendDocument(cfg, db, { name: 'Clerk', isAdmin: false }, send, { blobs, readable: new Set(['audit.report', 'res.partner', 'mail.template']), writeOptions });
    assert.equal(foreign.status, 400);
    assert.equal(foreign.body.error, 'Invalid mail template');
    const crossCompany = await sendDocument(cfg, db, { name: 'Clerk', isAdmin: false }, send, { blobs, readable: new Set(['audit.report', 'res.partner', 'mail.template']), writeOptions: { author: 'Clerk', isAdmin: false, companies: new Set([1, 2]) } });
    assert.equal(crossCompany.status, 400);
    assert.equal(crossCompany.body.error, 'Invalid mail template');
    const wizard = annualReportSendWizard(db, report.db.records['audit.report'].find((r) => r.id === report.id));
    const tplField = wizard.fields.find((f) => f.name === 'template_id');
    assert.equal(tplField.domain(template), false, 'the wizard excludes other-company templates');
    const sentPayload = runAnnualReportSend(db, report.db.records['audit.report'].find((r) => r.id === report.id), { email: true, mail_partner_ids: [partner.id], template_id: template.id });
    assert.equal(sentPayload.emailPayloads[report.id].template_id, null, 'runAnnualReportSend rejects other-company templates');
    assert.ok(!seen.some((line) => line.includes('RCPT TO')), 'no mail leaves the server');
    assert.ok(!seen.some((line) => line.includes('SECRET TERMS')), 'the stored file is never sent');
  } finally {
    server.close();
  }
});

test('the configurable statement PDF exports the report of the screen, not another one of the same kind', () => {
  const db = seed();
  const custom = create(db, 'account.report', { name: 'Custom P&L', kind: 'pnl', line_ids: [] });
  const shown = buildReportTable(custom.db, { report: 'pnl', reportId: custom.id, companyId: 1, from: FROM, to: TO });
  assert.equal(shown.rows.length, 0, 'the PDF holds the lines of the report of the screen');
  const standard = buildReportTable(custom.db, { report: 'pnl', companyId: 1, from: FROM, to: TO });
  assert.ok(standard.rows.length > 0, 'without the report of the screen the standard statement is exported');
  // A report of another company is refused.
  assert.throws(() => buildReportTable(custom.db, { report: 'pnl', reportId: custom.id, companyId: 2, from: FROM, to: TO }), /another company/);
});

test('the amount columns of a table with unequal widths follow each other', async () => {
  const columns = [{ label: 'Account' }, { label: 'Debit', width: 58 }, { label: 'Credit', width: 82 }, { label: 'Balance', width: 40 }];
  const widths = [58, 82, 40];
  const labelW = CONTENT_W - widths.reduce((sum, width) => sum + width, 0);
  const ltr = reportColumnSlots(columns, { isRtl: false });
  assert.equal(ltr.labelW, labelW);
  assert.equal(ltr.slots[1].x, MARGIN_X + labelW + widths[0] - 4);
  assert.equal(ltr.slots[2].x, MARGIN_X + labelW + widths[0] + widths[1] - 4);
  assert.equal(ltr.slots[3].x, MARGIN_X + labelW + widths[0] + widths[1] + widths[2] - 4);
  for (let index = 2; index < ltr.slots.length; index += 1) {
    assert.ok(ltr.slots[index].x - ltr.slots[index - 1].x >= widths[index - 1] - 4, 'the amount columns do not overlap');
  }
  // RTL mirrors the order: the first amount column is the rightmost one.
  const rtl = reportColumnSlots(columns, { isRtl: true });
  assert.equal(rtl.slots[1].x, MARGIN_X + widths[1] + widths[2] + 4);
  assert.equal(rtl.slots[2].x, MARGIN_X + widths[2] + 4);
  assert.equal(rtl.slots[3].x, MARGIN_X + 4);
  // An Arabic table with unequal widths still prints.
  const db = seed();
  const { pdf } = await pdfOf(db, 'ledger', { lang: 'ar' });
  assert.ok(pdf.toString('latin1').startsWith('%PDF-1.4'));
});

test('the ledger rows put every amount under its own column', () => {
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  const created = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100 }] });
  db = postMove(created.db, created.id);
  for (const kind of ['ledger', 'partnerLedger']) {
    const table = buildReportTable(db, { report: kind, companyId: 1, from: FROM, to: TO, partnerKind: 'both' });
    assert.ok(table.rows.length, kind);
    assert.ok(table.rows.every((row) => row.cells.length <= table.columns.length), kind + ': no row has more cells than columns');
    const labels = table.columns.map((column) => column.label);
    const initial = labels.indexOf('Initial Balance');
    const debit = labels.indexOf('Debit');
    const credit = labels.indexOf('Credit');
    const balance = labels.indexOf('Balance');
    assert.ok(initial >= 0 && initial < debit && debit < credit && credit < balance, kind + ': the opening balance has its own column');
    const section = table.rows.find((row) => row.kind === 'section');
    assert.ok(section, kind);
    assert.equal(section.cells.length, table.columns.length, kind + ': the section row fills every column');
    assert.notEqual(section.cells[initial], '', kind + ': the opening balance is shown under its own column');
    assert.notEqual(section.cells[balance], '', kind + ': the ending balance is shown under Balance');
    const detail = table.rows.find((row) => row.kind === 'detail' && row.cells[1]);
    assert.ok(detail, kind);
    assert.equal(detail.cells[initial], '', kind + ': a detail line has no opening balance of its own');
    assert.notEqual(detail.cells[debit] || detail.cells[credit], '', kind + ': detail debit/credit lands under Debit/Credit');
  }
});

test('the report PDF only covers the selected journal', () => {
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  const sale = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100 }] });
  db = postMove(sale.db, sale.id);
  const purchase = create(db, 'account.move', { move_type: 'in_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 50 }] });
  db = postMove(purchase.db, purchase.id);
  const sales = search(db, 'account.journal').find((journal) => journal.code === 'INV');
  const all = buildReportTable(db, { report: 'trial', companyId: 1, from: FROM, to: TO });
  const filtered = buildReportTable(db, { report: 'trial', companyId: 1, from: FROM, to: TO, journalIds: [sales.id] });
  // The filtered PDF is the PDF of the database without the entries of the other journals.
  const onlySales = { ...db, records: { ...db.records, 'account.move': db.records['account.move'].filter((move) => move.journal_id === sales.id) } };
  const expected = buildReportTable(onlySales, { report: 'trial', companyId: 1, from: FROM, to: TO });
  assert.deepEqual(filtered.rows, expected.rows, 'the PDF holds the entries of the selected journal only');
  assert.notDeepEqual(filtered.rows, all.rows);
  const emptyJournal = buildReportTable(db, { report: 'trial', companyId: 1, from: FROM, to: TO, journalIds: [] });
  assert.equal(emptyJournal.rows.length, 1, 'an empty journal filter leaves only the total row');
});

test('the annual report PDF puts every section amount under its own column', () => {
  const db = seed();
  const reports = search(db, 'account.report');
  const pnl = reports.find((report) => report.kind === 'pnl');
  const balance = reports.find((report) => report.kind === 'balance');
  // Section 1 shows credit (balance, credit) and Section 2 shows debit (balance, debit), so debit shifts from source col 1 to shared col 2.
  const mixed = {
    ...db,
    records: {
      ...db.records,
      'account.report': db.records['account.report'].map((report) => (
        report.id === pnl.id ? { ...report, show_credit: true } : report.id === balance.id ? { ...report, show_debit: true } : report
      )),
    },
  };
  const record = create(mixed, 'audit.report', { title: 'Annual 2024', start_date: '2024-01-01', end_date: '2024-12-31', company_id: 1, section_ids: [{ type: 'report', report_id: pnl.id, note: '', sequence: 10 }, { type: 'report', report_id: balance.id, note: '', sequence: 20 }] });
  const table = buildReportTable(record.db, { report: 'annualReport', annualReportId: record.id, companyId: 1 });
  assert.deepEqual(table.columns.map((column) => column.label), ['Account', 'Balance', 'Credit', 'Debit']);
  const pnlIndex = table.rows.findIndex((row) => row.cells[0] === pnl.name);
  const balanceIndex = table.rows.findIndex((row) => row.cells[0] === balance.name);
  assert.ok(pnlIndex >= 0 && balanceIndex > pnlIndex, 'the sections keep their order');
  const pnlRows = table.rows.slice(pnlIndex + 1, balanceIndex);
  const balanceRows = table.rows.slice(balanceIndex + 1);
  assert.ok(pnlRows.every((row) => row.cells.length === 4), 'the profit and loss rows fill every column');
  assert.ok(balanceRows.every((row) => row.cells.length === 4), 'the balance sheet rows fill every column');
  assert.ok(pnlRows.some((row) => row.cells[2] !== '') && pnlRows.every((row) => row.cells[3] === ''), 'P&L puts credit under Credit and leaves Debit empty');
  assert.ok(balanceRows.some((row) => row.cells[3] !== '') && balanceRows.every((row) => row.cells[2] === ''), 'Balance Sheet puts debit under Debit and leaves Credit empty');
});

test('the report PDF covers the companies the screen aggregates', () => {
  let db = seed();
  const branch = accountingCompany(db);
  db = branch.db;
  const journal = db.records['account.journal'].find((entry) => entry.code === 'MISC' && entry.company_id === branch.id);
  const expense = db.records['account.account'].find((account) => account.code === '600000' && account.company_id === branch.id);
  const payable = db.records['account.account'].find((account) => account.code === '230100' && account.company_id === branch.id);
  const posted = postEntry(db, { journal_id: journal.id, date: '2024-06-01', company: branch.id, lines: [{ account_id: expense.id, debit: 500 }, { account_id: payable.id, credit: 500 }] });
  db = posted.db ?? posted;
  const scoped = { ...db, settings: { ...db.settings, allowed_company_ids: [1, branch.id] } };
  const both = buildReportTable(scoped, { report: 'trial', companyId: null, companyIds: [1, branch.id], from: FROM, to: TO });
  const one = buildReportTable(scoped, { report: 'trial', companyId: 1, from: FROM, to: TO });
  assert.ok(both.rows.length > one.rows.length, 'the PDF holds the rows of both companies');
  assert.ok(both.rows.some((row) => String(row.cells[0]).includes(expense.name)), 'the branch account is in the PDF');
  assert.ok(both.filters.some((filter) => filter.includes('Accounting branch')), 'the PDF names the companies it covers');
  const pnlBoth = buildReportTable(scoped, { report: 'pnl', companyId: null, companyIds: [1, branch.id], from: FROM, to: TO });
  const pnlOne = buildReportTable(scoped, { report: 'pnl', companyId: 1, from: FROM, to: TO });
  const expRowBoth = pnlBoth.rows.find((row) => String(row.cells[0]).includes('Expenses'));
  const expRowOne = pnlOne.rows.find((row) => String(row.cells[0]).includes('Expenses'));
  assert.notEqual(expRowBoth?.cells[1], expRowOne?.cells[1], 'the configurable statement PDF aggregates all selected companies');
});

test('the PDF route refuses a company the user may not work in', async () => {
  const { url, stop } = await startServer();
  try {
    const admin = client(url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const foreign = await admin('POST', '/api/report/pdf', { report: 'trial', from: FROM, to: TO, company_ids: [1, 999] });
    assert.equal(foreign.status, 403);
    assert.equal(foreign.body.error, 'No access to that company');
  } finally {
    await stop();
  }
});

test('a character the fonts lack is printed as the fallback', async () => {
  const pdf = await renderReportPdf({
    title: 'Report',
    columns: [{ label: 'Account' }, { label: 'Balance', width: 80 }],
    rows: [{ kind: 'detail', cells: ['Badge \u{1F600}', '1.00'] }],
  });
  const text = pdfText(pdf);
  assert.ok(text.some((part) => part.includes('?')), 'the unsupported character shows the fallback');
  assert.ok(!text.some((part) => part.includes('\u{1F600}')), 'the unsupported character is not printed');
});

test('the aged report PDF only lists the selected partners', () => {
  let db = seed();
  const partners = search(db, 'res.partner').slice(0, 2);
  for (const partner of partners) {
    const created = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2023-01-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100 }] });
    db = postMove(created.db, created.id);
  }
  const all = buildReportTable(db, { report: 'agedReceivable', companyId: 1, to: TO });
  const one = buildReportTable(db, { report: 'agedReceivable', companyId: 1, to: TO, partnerIds: [partners[0].id] });
  assert.ok(all.rows.length > one.rows.length, 'the PDF holds the chosen partner only');
  assert.ok(!one.rows.some((row) => row.cells[0] === partners[1].name), 'the other partner is not listed');
});

test('the partner ledger PDF follows the selected account type', () => {
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  const sale = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100 }] });
  db = postMove(sale.db, sale.id);
  const purchase = create(db, 'account.move', { move_type: 'in_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 50 }] });
  db = postMove(purchase.db, purchase.id);
  const receivable = buildReportTable(db, { report: 'partnerLedger', companyId: 1, from: FROM, to: TO, partnerKind: 'receivable' });
  const both = buildReportTable(db, { report: 'partnerLedger', companyId: 1, from: FROM, to: TO, partnerKind: 'both' });
  assert.ok(both.rows.length > receivable.rows.length, 'the PDF of the "Both" selection holds the payable entries as well');
});

test('the statement PDF keeps the rows the screen shows', () => {
  const db = seed();
  const shown = buildReportTable(db, { report: 'pnl', companyId: 1, from: FROM, to: TO });
  const hidden = buildReportTable(db, { report: 'pnl', companyId: 1, from: FROM, to: TO, hideZeroLines: true });
  assert.ok(hidden.rows.length < shown.rows.length, 'the lines at zero are hidden like on the screen');
  // The rows of the PDF are the rows of the screen, with their account breakdown.
  const statement = findStatementReport(db, 'pnl', 1);
  const model = compareConfigurableReport(db, statement, [{ from: FROM, to: TO, label: '' }], { from: FROM, to: TO }, null, { companyId: 1, hideZeroLines: true });
  const expected = model.rows.length + model.rows.reduce((sum, row) => sum + (row.accountRows?.length ?? 0), 0);
  assert.equal(hidden.rows.length, expected, 'the PDF holds the rows of the screen');
});

test('the statement PDF keeps the selected horizontal group', () => {
  const db = seed();
  const partner = search(db, 'res.partner')[0];
  const group = create(db, 'account.report.horizontal.group', { name: 'By partner', company_id: 1, rule_ids: [{ field: 'partner', partner_ids: [partner.id] }] });
  const plain = buildReportTable(group.db, { report: 'pnl', companyId: 1, from: FROM, to: TO });
  const grouped = buildReportTable(group.db, { report: 'pnl', companyId: 1, from: FROM, to: TO, groupId: group.id });
  assert.ok(grouped.columns.length > plain.columns.length, 'the PDF holds the columns of the horizontal group');
  assert.ok(grouped.rows.some((row) => row.cells.length > (plain.rows[0]?.cells.length ?? 0)), 'the rows carry the values of the group');
});

test('a note longer than a page continues on the next page', async () => {
  const db = seed();
  const note = 'The note of the annual report. '.repeat(400);
  const record = create(db, 'audit.report', { title: 'Annual 2024', start_date: '2024-01-01', end_date: '2024-12-31', company_id: 1, section_ids: [{ type: 'note', note, sequence: 10 }] });
  const table = buildReportTable(record.db, { report: 'annualReport', annualReportId: record.id, companyId: 1 });
  const pdf = await renderReportPdf({ title: table.title, subtitle: table.subtitle, filters: table.filters, columns: table.columns, rows: table.rows, company: table.company });
  const pages = pdfPages(pdf);
  assert.ok(pages > 1, 'the note spans several pages');
  const text = pdfText(pdf);
  assert.ok(text.some((part) => part.includes('The note of the annual report.')), 'the note is printed');
  assert.equal(text.filter((part) => part === 'Account').length, pages, 'the table header repeats on every page of the long note');
});

test('the comparison columns stay on the page', async () => {
  const columns = [{ label: 'Account' }, ...Array.from({ length: 12 }, () => ({ label: 'P1', width: 92 }))];
  const layout = reportColumnLayout(columns);
  const total = layout.label + layout.widths.reduce((sum, width) => sum + width, 0);
  assert.ok(total <= CONTENT_W, 'the table fits the printable width');
  for (const slot of reportColumnSlots(columns, { isRtl: false }).slots) {
    assert.ok(slot.x >= 0 && slot.x <= PAGE_W - MARGIN_X + 4, 'no column runs off the page');
  }
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  const created = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 250 }] });
  db = postMove(created.db, created.id);
  const periods = Array.from({ length: 12 }, (unused, index) => ({ from: '2024-01-01', to: '2024-12-31', label: 'P' + index }));
  const table = buildReportTable(db, { report: 'pnl', companyId: 1, from: '2024-01-01', to: '2024-12-31', periods });
  assert.ok(table.columns.length <= reportMaxValueColumns() + 1, 'the PDF keeps the comparison columns that fit the page');
  const currency = findCompanyCurrencyRecord(db, 1);
  const formatted = formatCurrency(250, currency);
  assert.ok(table.rows.some((row) => row.cells.slice(1).includes(formatted)), 'the comparison columns contain actual numeric values');
  const pdf = await renderReportPdf({ title: table.title, subtitle: table.subtitle, filters: table.filters, columns: table.columns, rows: table.rows, company: table.company });
  assert.ok(pdf.toString('latin1').startsWith('%PDF-1.4'));
  assert.ok(pdfText(pdf).includes(formatted), 'the numeric comparison values are printed in the PDF');
});

test('the ledger PDF groups the lines by partner', () => {
  let db = seed();
  const partner = search(db, 'res.partner')[0];
  const created = create(db, 'account.move', { move_type: 'out_invoice', partner_id: partner.id, invoice_date: '2024-06-01', invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 100 }] });
  db = postMove(created.db, created.id);
  const flat = buildReportTable(db, { report: 'ledger', companyId: 1, from: FROM, to: TO });
  const grouped = buildReportTable(db, { report: 'ledger', companyId: 1, from: FROM, to: TO, groupByPartner: true });
  assert.ok(grouped.rows.some((row) => row.cells[0] === partner.name), 'the partner has its own block in the PDF');
  assert.ok(!flat.rows.some((row) => row.cells[0] === partner.name), 'the ledger without the grouping has no partner block');
});

test('the report pages send the filters of the screen to the PDF', () => {
  const reports = readFileSync(new URL('../src/views/Reports.jsx', import.meta.url), 'utf8');
  const configurable = readFileSync(new URL('../src/views/ConfigurableReport.jsx', import.meta.url), 'utf8');
  const reportsPayload = pdfPayload(reports);
  for (const key of ['journalIds: targetJournalIds', 'ledgerCompanyId', 'groupByPartner', 'company_ids: pdfCompanyIds', 'partnerKind: accountType']) {
    assert.ok(reportsPayload.includes(key), 'the report page sends ' + key);
  }
  assert.ok(!reportsPayload.includes("partnerPayable' ? 'payable'"), 'the report page does not force the payable account type');
  const configurablePayload = pdfPayload(configurable);
  for (const key of ['reportId: report.id', 'hideZeroLines', 'includeZeroRows', 'groupId', 'company_ids: pdfCompanyIds', 'journalIds: targetJournalIds']) {
    assert.ok(configurablePayload.includes(key), 'the statement page sends ' + key);
  }
});

test('grouped statements with more than 12 value columns render every column and repeat the label column', async () => {
  let db = seed();
  const currency = findCompanyCurrencyRecord(db, 1);
  const partners = [];
  const amounts = [];
  for (let i = 1; i <= 14; i += 1) {
    const partner = create(db, 'res.partner', { name: `Group Partner ${String(i).padStart(2, '0')}` });
    db = partner.db;
    partners.push(partner.id);
    const price = 1000 + i * 111;
    amounts.push(formatCurrency(price, currency));
    const inv = create(db, 'account.move', {
      move_type: 'out_invoice',
      partner_id: partner.id,
      invoice_date: '2024-06-01',
      invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: price }],
    });
    db = postMove(inv.db, inv.id);
  }
  const group = create(db, 'account.report.horizontal.group', {
    name: 'Fourteen Partners',
    company_id: 1,
    rule_ids: [{ field: 'partner', partner_ids: partners }],
  });
  db = group.db;

  const table = buildReportTable(db, { report: 'pnl', companyId: 1, from: FROM, to: TO, groupId: group.id });
  assert.ok(table.columns.length > 13, `expected > 12 value columns, got ${table.columns.length - 1}`);

  for (const lang of ['en', 'ar']) {
    const pdf = await renderReportPdf({
      title: table.title,
      subtitle: table.subtitle,
      filters: table.filters,
      columns: table.columns,
      rows: table.rows,
      company: table.company,
      lang,
    });
    const text = pdfText(pdf);
    const pages = pdfPages(pdf);
    assert.ok(pages > 1, `${lang}: wide grouped table splits across pages`);
    for (let i = 0; i < 14; i += 1) {
      assert.ok(text.includes(amounts[i]), `${lang}: value column ${i + 1} amount ${amounts[i]} is rendered`);
    }
    const labelHeader = lang === 'ar' ? 'الحساب' : 'Account';
    assert.equal(text.filter((part) => part === labelHeader).length, pages, `${lang}: label column header repeats on every section page`);
  }
});

test('large positive and negative currency amounts in grouped statements do not overlap adjacent columns', async () => {
  let db = seed();
  const currency = findCompanyCurrencyRecord(db, 1);
  const values = [
    1000000, -1000000, 2500000.5, -1234567.89,
    3100000, -987654.32, 4200000, -2100000,
    5300000, -3200000, 6400000, -4300000,
  ];
  const partners = [];
  for (let i = 0; i < values.length; i += 1) {
    const partner = create(db, 'res.partner', { name: `Big Partner ${i + 1}` });
    db = partner.db;
    partners.push(partner.id);
    const amount = values[i];
    const inv = create(db, 'account.move', {
      move_type: amount >= 0 ? 'out_invoice' : 'out_refund',
      partner_id: partner.id,
      invoice_date: '2024-06-01',
      invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: Math.abs(amount) }],
    });
    db = postMove(inv.db, inv.id);
  }
  const group = create(db, 'account.report.horizontal.group', {
    name: 'Twelve Big Partners',
    company_id: 1,
    rule_ids: [{ field: 'partner', partner_ids: partners }],
  });
  db = group.db;

  const table = buildReportTable(db, { report: 'pnl', companyId: 1, from: FROM, to: TO, groupId: group.id });
  const formatted = values.map((v) => formatCurrency(v, currency));
  const measurer = createPdfBuilder('', false, (s) => s);

  for (const lang of ['en', 'ar']) {
    const pdf = await renderReportPdf({
      title: table.title,
      subtitle: table.subtitle,
      filters: table.filters,
      columns: table.columns,
      rows: table.rows,
      company: table.company,
      lang,
    });
    const spans = pdfSpans(pdf);
    const text = spans.map((s) => s.text);
    for (const expected of formatted) {
      assert.ok(text.includes(expected), `${lang}: large amount ${expected} is rendered in full`);
    }
    // Group spans by (page, y) and verify no two spans on the same baseline overlap horizontally.
    const byLine = new Map();
    for (const span of spans) {
      const key = `${span.page}:${span.y.toFixed(2)}`;
      if (!byLine.has(key)) byLine.set(key, []);
      byLine.get(key).push(span);
    }
    for (const [key, lineSpans] of byLine) {
      if (lineSpans.length < 2) continue;
      const sorted = [...lineSpans].sort((a, b) => a.x - b.x);
      for (let i = 1; i < sorted.length; i += 1) {
        const prev = sorted[i - 1];
        const curr = sorted[i];
        const prevW = measureSpanWidth(measurer, prev.text, prev.size);
        assert.ok(
          prev.x + prevW <= curr.x + 0.5,
          `${lang} line ${key}: "${prev.text}" (x=${prev.x.toFixed(1)}, w=${prevW.toFixed(1)}) overlaps "${curr.text}" (x=${curr.x.toFixed(1)})`,
        );
      }
    }
  }
});

test('snapshot PDF accepts its frozen consolidated company scope', async () => {
  const { url, stop } = await startServer();
  try {
    const admin = client(url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const { body: db } = await admin('GET', '/api/db');
    const branch = create(db, 'res.company', { name: 'Snapshot branch', currency_id: db.records['res.company'][0].currency_id });
    assert.equal((await admin('POST', '/api/diff', diffDb(db, branch.db))).status, 200);
    const { body: afterBranch } = await admin('GET', '/api/db');
    const selected = { ...afterBranch, settings: { ...afterBranch.settings, allowed_company_ids: [1, branch.id] } };
    assert.equal((await admin('POST', '/api/diff', diffDb(afterBranch, selected))).status, 200);
    const { body: scope } = await admin('GET', '/api/db');
    const report = findStatementReport(scope, 'pnl', 1);
    const enabled = write(scope, 'account.report', report.id, { enable_snapshots: true });
    assert.equal((await admin('POST', '/api/diff', diffDb(scope, enabled))).status, 200);
    const lines = structuredSnapshotLines([['Lines', 'Current', 'Prior'], ...Array.from({ length: 1400 }, (_, index) => [`Account ${index} ${'x'.repeat(60)}`, index, index + 1])], [], (value) => value, null, null, { compact: true });
    assert.ok(JSON.stringify(lines).length > 100000);
    const saved = createReportSnapshot(enabled, report, lines, { company_id: 1, companyIds: [1, branch.id], date_from: FROM, date_to: TO }, { login: 'admin', companies: new Set([1, branch.id]) });
    const savedResponse = await admin('POST', '/api/diff', diffDb(enabled, saved.db));
    assert.equal(savedResponse.status, 200, savedResponse.body?.error);
    for (const companyScope of [{ company_id: 1 }, { company_ids: [1, branch.id] }]) {
      const response = await admin('POST', '/api/report/pdf', { report: 'snapshot', snapshotId: saved.id, ...companyScope });
      assert.equal(response.status, 200);
      assert.ok(response.body.toString('latin1').startsWith('%PDF-'));
    }
    const wrong = await admin('POST', '/api/report/pdf', { report: 'snapshot', snapshotId: saved.id, company_ids: [1] });
    assert.equal(wrong.status, 404);
  } finally { await stop(); }
});
