/**
 * Local stand-in for the Egyptian Tax Authority preprod hosts and for the signing middleware, so ETA filing can be
 * tried end to end without a taxpayer account or a USB token. It follows the published SDK contract
 * (https://sdk.invoicing.eta.gov.eg); passing here is not a certification by ETA.
 *
 *   node scripts/eta-simulator.mjs [port]      then start the server with the MIZAN_ETA_* values it prints.
 */
import { createHash, randomBytes, randomUUID, X509Certificate } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const HOST = '127.0.0.1';
const MAX_SUBMISSION_BYTES = 1024 * 1024;
// Any request body past this is refused with 413 and discarded; submissions keep ETA's own 1 MiB answer.
const MAX_BODY_BYTES = 2 * MAX_SUBMISSION_BYTES;
// A refused upload is still read (and discarded) so the client can take the 413, until it pauses for this long.
const REFUSED_LINGER_MS = 1000;
const REQUEST_TIMEOUT_MS = 30 * 1000;
const CERT_DAYS = 3650; // long enough for a simulator left running
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_SEARCH_DAYS = 30;
const DIGESTED_DATA_OID = '1.2.840.113549.1.7.5'; // content type of ETA's published sample signature
const REQUIRED = ['issuer', 'receiver', 'documentType', 'documentTypeVersion', 'dateTimeIssued', 'taxpayerActivityCode', 'internalID', 'invoiceLines',
  'totalSalesAmount', 'totalDiscountAmount', 'netAmount', 'taxTotals', 'totalAmount', 'extraDiscountAmount', 'totalItemsDiscountAmount', 'signatures'];

/** The openssl command (Git for Windows ships one), or null when this machine has none with CAdES support. */
export function findOpenssl() {
  return ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe'].find((bin) => {
    if (bin.includes('/') && !existsSync(bin)) return false;
    // openssl prints its help on stderr (and some builds exit non-zero), so look for -cades in both streams.
    const help = spawnSync(bin, ['cms', '-help'], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    return !help.error && /-cades/.test(`${help.stdout ?? ''}${help.stderr ?? ''}`);
  }) ?? null;
}

/** ETA's published serialization pseudo-code, written independently of src/models/etaEg.js so the two check each other. */
export function canonical(value) {
  if (value === null || typeof value !== 'object') return typeof value === 'string' ? JSON.stringify(value) : `"${value ?? ''}"`;
  let out = '';
  for (const [name, item] of Object.entries(value)) {
    const label = `"${name.toUpperCase()}"`;
    out += label;
    if (Array.isArray(item)) for (const element of item) out += label + canonical(element);
    else out += canonical(item);
  }
  return out;
}

/** A throwaway signing certificate in a private temp folder, and CAdES-BES sign/verify over it. */
function testSigner(openssl) {
  const dir = mkdtempSync(join(tmpdir(), 'mizan-eta-sim-'));
  // The private key goes with the process, however it ends (short of being killed), or earlier with close().
  const close = () => {
    process.off('exit', close);
    rmSync(dir, { recursive: true, force: true });
  };
  process.on('exit', close);
  const file = (name) => join(dir, name);
  const run = (args) => execFileSync(openssl, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  writeFileSync(file('req.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=Mizan ETA simulator (test only)\n[ext]\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=emailProtection\n');
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', String(CERT_DAYS), '-sha256', '-config', file('req.cnf'), '-keyout', file('key.pem'), '-out', file('cert.pem')]);
  // Each sign or verify works on its own files and removes them whether openssl succeeded or not.
  const scratch = (operation) => {
    const names = { txt: file(`${randomUUID()}.txt`), der: file(`${randomUUID()}.der`), out: file(`${randomUUID()}.out`) };
    try {
      return operation(names);
    } finally {
      for (const name of Object.values(names)) rmSync(name, { force: true });
    }
  };
  return {
    dir,
    certificate: () => new X509Certificate(readFileSync(file('cert.pem'))),
    subject: new X509Certificate(readFileSync(file('cert.pem'))).subject,
    sign: (text) => scratch(({ txt, der }) => {
      writeFileSync(txt, text, 'utf8');
      run(['cms', '-sign', '-cades', '-binary', '-md', 'sha256', '-econtent_type', DIGESTED_DATA_OID, '-signer', file('cert.pem'), '-inkey', file('key.pem'), '-in', txt, '-outform', 'DER', '-out', der]);
      return readFileSync(der).toString('base64');
    }),
    verify: (text, signature) => scratch(({ txt, der, out }) => {
      writeFileSync(txt, text, 'utf8');
      writeFileSync(der, Buffer.from(String(signature), 'base64'));
      try {
        run(['cms', '-verify', '-cades', '-binary', '-inform', 'DER', '-in', der, '-content', txt, '-CAfile', file('cert.pem'), '-out', out]);
        return true;
      } catch {
        return false;
      }
    }),
    close,
  };
}

const near = (a, b) => Math.abs(Number(a) - Number(b)) < 0.00002;
const issue = (code, message, target) => ({ code, message, target });
/** The issuer signature; ETA's sample names its kind `signatureType`, its field table `type`. */
const issuerSignature = (doc) => doc.signatures.find((s) => (s?.signatureType ?? s?.type) === 'I' && s.value);

/** A well-formed UTC time that exists on the calendar (no 2026-02-30) and is not in the future. */
function issueDateValid(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z') && time <= Date.now();
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
/** An invoice line the later checks can read: an object whose taxes, if any, are a list of objects. */
const lineReadable = (line) => isObject(line) && (line.taxableItems == null || (Array.isArray(line.taxableItems) && line.taxableItems.every(isObject)));

/** Checks ETA makes before it accepts a document; a failure lands in rejectedDocuments. */
function structureError(doc) {
  const missing = REQUIRED.find((key) => doc[key] === undefined || doc[key] === null || doc[key] === '');
  if (missing) return issue('BadStructure', `The field ${missing} is required`, missing);
  if (!['i', 'c', 'd'].includes(String(doc.documentType).toLowerCase())) return issue('BadStructure', 'Unknown document type', 'documentType');
  if (!['0.9', '1.0'].includes(doc.documentTypeVersion)) return issue('BadStructure', 'Unknown document type version', 'documentTypeVersion');
  if (!Array.isArray(doc.invoiceLines) || !doc.invoiceLines.length) return issue('BadStructure', 'At least one invoice line is required', 'invoiceLines');
  const unreadable = doc.invoiceLines.findIndex((line) => !lineReadable(line));
  if (unreadable >= 0) return issue('BadStructure', 'The invoice line is not well formed', `invoiceLines[${unreadable}]`);
  if (!Array.isArray(doc.taxTotals)) return issue('BadStructure', 'taxTotals must be a list', 'taxTotals');
  if (!issueDateValid(doc.dateTimeIssued)) return issue('BadArgument', 'The issue date must be a past UTC time', 'dateTimeIssued');
  // Version 0.9 is 1.0 without the signature check.
  if (!Array.isArray(doc.signatures) || (doc.documentTypeVersion === '1.0' && !issuerSignature(doc))) return issue('BadStructure', 'The issuer signature is required', 'signatures');
  return null;
}

/** Checks ETA makes after accepting a document, one entry per failed step. */
function validationErrors(doc, { signer, documents }) {
  const { signatures: _signatures, ...unsigned } = doc;
  const errors = [];
  const fail = (name, code, error, propertyPath) => errors.push({ name, status: 'Invalid', error: { errorCode: code, error: name, innerError: [{ errorCode: code, error, propertyPath }] } });
  if (doc.documentTypeVersion === '1.0' && !signer.verify(canonical(unsigned), issuerSignature(doc).value)) fail('Signature Validator', '4043', 'The signature does not match the document', 'signatures');
  const sum = (key) => doc.invoiceLines.reduce((total, line) => total + Number(line[key]), 0);
  for (const [i, line] of doc.invoiceLines.entries()) {
    const taxes = (line.taxableItems ?? []).reduce((total, t) => total + (t.taxType === 'T4' ? -1 : 1) * Number(t.amount), 0);
    if (!near(line.salesTotal, Number(line.quantity) * Number(line.unitValue?.amountEGP))) fail('Calculation Validator', '4020', 'salesTotal is not quantity x unit price', `invoiceLines[${i}].salesTotal`);
    if (!near(line.netTotal, Number(line.salesTotal) - Number(line.discount?.amount ?? 0))) fail('Calculation Validator', '4020', 'netTotal is not salesTotal less the discount', `invoiceLines[${i}].netTotal`);
    if (!near(line.total, Number(line.netTotal) + taxes - Number(line.itemsDiscount ?? 0))) fail('Calculation Validator', '4020', 'total is not netTotal plus taxes', `invoiceLines[${i}].total`);
  }
  const lineDiscounts = doc.invoiceLines.reduce((total, line) => total + Number(line.discount?.amount ?? 0), 0);
  if (!near(doc.totalDiscountAmount, lineDiscounts)) fail('Calculation Validator', '4020', 'totalDiscountAmount is not the sum of the line discounts', 'totalDiscountAmount');
  const byType = (items) => items.reduce((totals, t) => totals.set(t?.taxType, (totals.get(t?.taxType) ?? 0) + Number(t?.amount)), new Map());
  const lineTaxes = byType(doc.invoiceLines.flatMap((line) => line.taxableItems ?? []));
  const declared = byType(doc.taxTotals);
  for (const type of new Set([...lineTaxes.keys(), ...declared.keys()])) {
    if (!near(declared.get(type) ?? 0, lineTaxes.get(type) ?? 0)) fail('Calculation Validator', '4020', `taxTotals for ${type} is not the sum of the line taxes`, 'taxTotals');
  }
  if (!near(doc.totalSalesAmount, sum('salesTotal'))) fail('Calculation Validator', '4020', 'totalSalesAmount is not the sum of the lines', 'totalSalesAmount');
  if (!near(doc.netAmount, sum('netTotal'))) fail('Calculation Validator', '4020', 'netAmount is not the sum of the lines', 'netAmount');
  if (!near(doc.totalAmount, sum('total') - Number(doc.extraDiscountAmount))) fail('Calculation Validator', '4020', 'totalAmount is not the sum of the lines', 'totalAmount');
  if (String(doc.documentType).toLowerCase() !== 'i') {
    const references = doc.references ?? [];
    const original = (uuid) => documents.find((d) => d.uuid === uuid);
    if (!Array.isArray(references) || !references.length || references.some((uuid) => original(uuid)?.status !== 'valid' || original(uuid)?.document.receiver?.id !== doc.receiver?.id)) {
      fail('Referenced Documents Validator', '4055', 'A referenced document is missing, not valid or of another receiver', 'references');
    }
  }
  return errors;
}

/**
 * Start the simulator. `faults` steers the next calls: `dropReply` files the document and then cuts the connection,
 * `unavailable` answers 503, `stayPending` keeps documents in validation.
 */
export async function startEtaSimulator({ port = 0, taxpayerId = '123456789', clientId = 'sim-client', clientSecret = randomBytes(12).toString('hex'), tokenSeconds = 3600, searchPageSize = null, openssl = findOpenssl(), maxBodyBytes = MAX_BODY_BYTES, requestTimeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  if (!openssl) throw new Error('The ETA simulator needs openssl 3 or later to sign and verify');
  const signer = testSigner(openssl);
  const tokens = new Map();
  const documents = [];
  const submissions = new Map();
  const calls = { token: 0, sign: 0, submit: 0, details: 0, search: 0 };
  const faults = { dropReply: false, unavailable: false, stayPending: false };

  const settle = (d) => {
    if (d.status !== 'submitted' || faults.stayPending) return;
    d.errors = validationErrors(d.document, { signer, documents });
    d.status = d.errors.length ? 'invalid' : 'valid';
  };

  const submit = (req, body, res) => {
    calls.submit += 1;
    if (faults.unavailable) return send(res, 503, { error: issue('Unavailable', 'Service unavailable') });
    if (Buffer.byteLength(body) > MAX_SUBMISSION_BYTES) return send(res, 400, { error: issue('MaximumSizeExceeded', 'The submission is too large') });
    let parsed;
    try { parsed = JSON.parse(body); } catch { parsed = null; }
    if (!/^application\/json/.test(req.headers['content-type'] ?? '') || !Array.isArray(parsed?.documents) || !parsed.documents.length) {
      return send(res, 400, { error: issue('BadStructure', 'The submission has no documents') });
    }
    if (parsed.documents.some((d) => d?.issuer?.id !== taxpayerId)) return send(res, 403, { error: issue('IncorrectSubmitter', 'The submitter is not the issuer') });
    const hash = createHash('sha256').update(parsed.documents.map(({ signatures: _signatures, ...d }) => canonical(d)).join('')).digest('hex');
    const left = (submissions.get(hash) ?? 0) + DUPLICATE_WINDOW_MS - Date.now();
    if (left > 0) return send(res, 422, { error: issue('DuplicateSubmission', 'The same submission was just received') }, { 'Retry-After': String(Math.ceil(left / 1000)) });
    const submissionUUID = randomBytes(13).toString('hex').toUpperCase();
    const acceptedDocuments = [];
    const rejectedDocuments = [];
    for (const document of parsed.documents) {
      const error = structureError(document);
      if (error) {
        rejectedDocuments.push({ internalId: document.internalID ?? null, error: { ...issue('ValidationError', 'The document is not valid'), details: [error] } });
        continue;
      }
      const record = { uuid: randomBytes(13).toString('hex').toUpperCase(), longId: randomBytes(20).toString('hex').toUpperCase(), submissionUUID, internalId: document.internalID, status: 'submitted', received: new Date().toISOString(), errors: [], document };
      documents.push(record);
      acceptedDocuments.push({ uuid: record.uuid, longId: record.longId, internalId: record.internalId });
    }
    if (acceptedDocuments.length) submissions.set(hash, Date.now());
    if (faults.dropReply) return res.destroy();
    return send(res, 202, { submissionUUID: acceptedDocuments.length ? submissionUUID : null, acceptedDocuments, rejectedDocuments });
  };

  const details = (uuid, res) => {
    calls.details += 1;
    const d = documents.find((x) => x.uuid === uuid);
    if (!d) return send(res, 404, { error: issue('NotFound', 'Document not found') });
    settle(d);
    return send(res, 200, { status: d.status, submissionUUID: d.submissionUUID, longId: d.longId, dateTimeRecevied: d.received, validationResults: { status: d.status, validationSteps: d.errors.length ? d.errors : [{ name: 'All', status: 'Valid', error: null }] } });
  };

  const search = (query, res) => {
    calls.search += 1;
    const from = Date.parse(query.get('submissionDateFrom') ?? query.get('issueDateFrom') ?? '');
    const to = Date.parse(query.get('submissionDateTo') ?? query.get('issueDateTo') ?? '');
    if (!Number.isFinite(from) || !Number.isFinite(to) || to - from > MAX_SEARCH_DAYS * 86400000) return send(res, 400, { error: issue('BadArgument', 'A date range of at most 30 days is required') });
    documents.forEach(settle);
    const found = documents.filter((d) => Date.parse(d.received) >= from && Date.parse(d.received) <= to && (!query.get('internalID') || d.internalId === query.get('internalID')));
    const start = Number(query.get('continuationToken')) || 0;
    const size = searchPageSize ?? (Number(query.get('pageSize')) || 100);
    const result = found.slice(start, start + size).map((d) => ({ uuid: d.uuid, submissionUUID: d.submissionUUID, longId: d.longId, internalId: d.internalId, issuerId: taxpayerId, dateTimeReceived: d.received, status: d.status[0].toUpperCase() + d.status.slice(1) }));
    return send(res, 200, { result, metadata: { continuationToken: start + size < found.length ? String(start + size) : 'EndofResultSet' } });
  };

  const handle = (req, body, res) => {
    const url = new URL(req.url, `http://${HOST}`);
    const route = `${req.method} ${url.pathname}`;
    if (route === 'POST /sign') {
      calls.sign += 1;
      return res.writeHead(200, { 'content-type': 'text/plain' }).end(signer.sign(body));
    }
    if (route === 'POST /connect/token') {
      calls.token += 1;
      const basic = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`;
      if (req.headers.authorization !== basic || new URLSearchParams(body).get('grant_type') !== 'client_credentials') return send(res, 400, { error: 'invalid_client' });
      const token = randomBytes(24).toString('base64url');
      tokens.set(token, Date.now() + tokenSeconds * 1000);
      return send(res, 200, { access_token: token, token_type: 'Bearer', expires_in: tokenSeconds, scope: 'InvoicingAPI' });
    }
    if (!(tokens.get((req.headers.authorization ?? '').replace(/^Bearer /, '')) > Date.now())) return send(res, 401, { error: issue('Unauthorized', 'The token is missing or expired') });
    if (route === 'POST /api/v1.0/documentsubmissions/') return submit(req, body, res);
    if (route === 'GET /api/v1.0/documents/search') return search(url.searchParams, res);
    const uuid = req.method === 'GET' && url.pathname.match(/^\/api\/v1\.0\/documents\/([^/]+)\/details$/)?.[1];
    return uuid ? details(uuid, res) : send(res, 404, { error: issue('NotFound', 'Unknown path') });
  };

  // Bodies are bounded as they arrive, before any route (/sign included) sees them; a slow request times out.
  const server = createServer({ requestTimeout: requestTimeoutMs, headersTimeout: Math.min(requestTimeoutMs, 60 * 1000), connectionsCheckingInterval: Math.min(requestTimeoutMs, 1000) }, (req, res) => {
    const tooLarge = () => {
      req.removeAllListeners('data');
      req.removeAllListeners('end');
      // The whole answer goes out now, but the connection stays open (discarding input) until the client stops sending
      // (requestTimeout bounds it): closing it over unread input resets it, and Windows then drops the 413 before it is read.
      const text = JSON.stringify({ error: issue('MaximumSizeExceeded', 'The request body is too large') });
      res.writeHead(413, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), connection: 'close' });
      res.write(text);
      const finish = () => res.end();
      const linger = setTimeout(finish, REFUSED_LINGER_MS);
      req.on('data', () => linger.refresh());
      req.once('end', finish);
      req.once('close', () => clearTimeout(linger));
    };
    if (Number(req.headers['content-length']) > maxBodyBytes) return tooLarge();
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        chunks.length = 0;
        return tooLarge();
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        handle(req, Buffer.concat(chunks).toString('utf8'), res);
      } catch (error) {
        send(res, 500, { error: issue('SimulatorError', error.message) });
      }
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HOST, resolve);
  }).catch((error) => {
    signer.close();
    throw error;
  });
  const url = `http://${HOST}:${server.address().port}`;
  return {
    url, calls, documents, faults, signerSubject: signer.subject, signerDir: signer.dir, signerCertificate: signer.certificate,
    env: { MIZAN_ETA_CLIENT_ID: clientId, MIZAN_ETA_CLIENT_SECRET: clientSecret, MIZAN_ETA_TAXPAYER_ID: taxpayerId, MIZAN_ETA_SIGNER_URL: `${url}/sign`, MIZAN_ETA_ID_URL: url, MIZAN_ETA_API_URL: url },
    expireTokens: () => tokens.clear(),
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => { server.close(resolve); });
      signer.close();
    },
  };
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(body));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(0));
  const sim = await startEtaSimulator({ port: Number(process.argv[2]) || 18080, taxpayerId: process.env.MIZAN_ETA_TAXPAYER_ID || '123456789', clientSecret: process.env.MIZAN_ETA_CLIENT_SECRET || 'sim-secret' });
  process.stdout.write(`ETA simulator at ${sim.url} (test only)\n${Object.entries(sim.env).map(([k, v]) => `${k}=${v}`).join('\n')}\n`);
}
