// Report PDF export: the route, the company scoping, the Arabic rendering, the repeated table header
// and the annual report email with its PDF attachment.
import '../src/models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { inflateSync } from 'node:zlib';
import { diffDb } from '../src/sync.js';
import { create, search } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { postMove } from '../src/models/accounting.js';
import { configurableReport } from '../src/models/configurableReports.js';
import { findStatementReport } from '../src/models/statementReports.js';
import { formatCurrency, findCompanyCurrencyRecord } from '../src/money.js';
import { annualReportSendWizard, runAnnualReportSend } from '../src/models/auditreport.js';
import { buildReportTable, REPORT_PDF_KINDS } from './reportTables.js';
import { renderReportPdf } from './reportPdf.js';
import { startServer as spawnTestServer } from './test-server.js';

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

/** The text the PDF shows: every drawn span carries its characters as the marked-content actual text. */
function pdfText(buffer) {
  const raw = buffer.toString('latin1');
  const parts = [];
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
    for (const am of text.matchAll(/\/ActualText\s*(\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]*>)/g)) {
      const value = am[1];
      if (value.startsWith('(')) parts.push(decodePdfString(value.slice(1, -1)));
      else {
        const hex = value.slice(1, -1).replace(/\s+/g, '');
        const bytes = Buffer.from(hex, 'hex');
        parts.push(bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff
          ? bytes.subarray(2).swap16().toString('utf16le')
          : bytes.toString('latin1'));
      }
    }
  }
  return parts;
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
    for (const report of REPORT_PDF_KINDS.filter((kind) => kind !== 'annualReport')) {
      const res = await admin('POST', '/api/report/pdf', { report, from: FROM, to: TO, company_id: 1 });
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
