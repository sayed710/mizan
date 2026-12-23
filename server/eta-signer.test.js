// scripts/eta-signer.ps1 signs with a throwaway certificate file; openssl then checks the CAdES-BES signature.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { findOpenssl } from '../scripts/eta-simulator.mjs';

const openssl = findOpenssl();
// Windows PowerShell is on every Windows PC and is what the signer is written for; elsewhere use PowerShell 7 if present.
const shell = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const missing = !openssl ? 'openssl 3 is not installed' : spawnSync(shell, ['-NoProfile', '-Command', 'exit 0'], { timeout: 30000 }).status !== 0 && `${shell} is not installed`;
const options = { skip: missing || false };
const script = fileURLToPath(new URL('../scripts/eta-signer.ps1', import.meta.url));
const DOCUMENT = '"ISSUER""ADDRESS""COUNTRY""EG""NAME""شركة ميزان""TOTALAMOUNT""114"';
const TOKEN = 'signer-test-token-0001';
let dir;
let signer;
let port;

const freePort = () => new Promise((resolve) => {
  const probe = createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
});
const post = (body, { method = 'POST', path = '/sign', headers = {}, timeout, address = 'localhost' } = {}) => new Promise((resolve, reject) => {
  const req = request({ host: address, port, path, method, signal: timeout && AbortSignal.timeout(timeout), headers: { 'content-length': Buffer.byteLength(body), authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
    let text = '';
    res.setEncoding('utf8').on('data', (part) => { text += part; }).on('end', () => resolve({ status: res.statusCode, text }));
  });
  req.on('error', reject).end(body);
});

const start = (args, token = TOKEN) => spawn(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MIZAN_ETA_SIGNER_TOKEN: token } });
const refusal = async (args, token) => {
  const child = start(args, token);
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (part) => { output += part; });
  const [code] = await once(child, 'close');
  assert.notEqual(code, 0);
  return output.replace(/\s+/g, ' ');
};

before(async () => {
  if (missing) return;
  dir = mkdtempSync(join(tmpdir(), 'mizan-eta-signer-'));
  const run = (args) => execFileSync(openssl, args, { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'req.cnf'), '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ext\n[dn]\nCN=Mizan signer test\n[ext]\nkeyUsage=critical,digitalSignature,nonRepudiation\nextendedKeyUsage=emailProtection\n');
  run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-sha256', '-config', 'req.cnf', '-keyout', 'key.pem', '-out', 'cert.pem']);
  run(['pkcs12', '-export', '-inkey', 'key.pem', '-in', 'cert.pem', '-out', 'cert.pfx', '-passout', 'pass:']);
  port = await freePort();
  signer = start(['-PfxFile', join(dir, 'cert.pfx'), '-Port', String(port)]);
  await new Promise((resolve, reject) => {
    let output = '';
    const watch = (part) => { output += part; if (output.includes('MIZAN_ETA_SIGNER_URL=')) resolve(); };
    signer.stdout.on('data', watch);
    signer.stderr.on('data', watch);
    signer.once('exit', () => reject(new Error(`The signer stopped: ${output}`)));
  });
});
after(() => {
  signer?.kill();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('the signature is a detached CAdES-BES over the exact document, with the attributes of the ETA sample', options, async () => {
  const { status, text } = await post(DOCUMENT);
  assert.equal(status, 200, text);
  writeFileSync(join(dir, 'sig.der'), Buffer.from(text, 'base64'));
  const verify = (content) => {
    writeFileSync(join(dir, 'doc.txt'), content);
    return spawnSync(openssl, ['cms', '-verify', '-cades', '-binary', '-inform', 'DER', '-in', 'sig.der', '-content', 'doc.txt', '-CAfile', 'cert.pem', '-out', 'out.txt'], { cwd: dir, encoding: 'utf8' });
  };
  assert.equal(verify(DOCUMENT).status, 0, verify(DOCUMENT).stderr);
  assert.notEqual(verify(`${DOCUMENT} `).status, 0);
  const printed = execFileSync(openssl, ['cms', '-cmsout', '-print', '-noout', '-inform', 'DER', '-in', 'sig.der'], { cwd: dir, encoding: 'utf8' });
  assert.match(printed, /eContentType: pkcs7-digestData/);
  assert.match(printed, /eContent: <ABSENT>/);
  for (const attribute of ['contentType', 'signingTime', 'messageDigest', 'id-smime-aa-signingCertificateV2']) assert.ok(printed.includes(`object: ${attribute}`), attribute);
  assert.match(printed, /unsignedAttrs:\s*<ABSENT>/);
});

test('the signer refuses web pages, other text, other paths and oversized bodies, then keeps working', options, async () => {
  assert.equal((await post(DOCUMENT, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await post('I owe you 1000')).status, 400);
  assert.equal((await post('', { method: 'GET' })).status, 404);
  assert.equal((await post(DOCUMENT, { path: '/other' })).status, 404);
  assert.equal((await post('"ISSUER"'.padEnd(1024 * 1024 + 1, 'x'))).status, 413);
  // DNS rebinding: Windows drops a call made under another name without an answer, .NET elsewhere answers 404.
  const rebound = await post(DOCUMENT, { timeout: 1500, headers: { host: `rebound.example:${port}` } }).catch(() => ({ status: 0 }));
  assert.notEqual(rebound.status, 200);
  assert.equal((await post(DOCUMENT)).status, 200);
});

test('only a caller on this computer that knows the token gets a signature', options, async () => {
  for (const authorization of ['', 'Bearer', `Bearer ${TOKEN}x`, `bearer ${TOKEN}`, TOKEN]) {
    assert.equal((await post(DOCUMENT, { headers: { authorization } })).status, 401, authorization);
  }
  // Another machine reaches Windows' listener with `Host: localhost`; elsewhere .NET listens on the loopback address only.
  const lan = Object.values(networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal)?.address;
  if (!lan) return;
  const remote = await post(DOCUMENT, { address: lan, timeout: 3000, headers: { host: `localhost:${port}` } }).catch(() => ({ status: 0 }));
  assert.ok([0, 403].includes(remote.status), String(remote.status));
});

test('a caller that never finishes its document does not hold up the next one', options, async () => {
  const stalled = request({ host: 'localhost', port, path: '/sign', method: 'POST', headers: { 'content-length': 100, authorization: `Bearer ${TOKEN}` } });
  stalled.on('error', () => {});
  stalled.write('"ISSUER"');
  await setTimeout(200);
  assert.equal((await post(DOCUMENT, { timeout: 20000 })).status, 200);
  stalled.destroy();
});

test('the signer does not start without a token or with a mistyped thumbprint', options, async () => {
  const [short, mistyped, incomplete] = await Promise.all([
    refusal(['-TaxId', '123456789'], 'short'),
    refusal(['-TaxId', '123456789', '-Thumbprint', 'zz']),
    refusal(['-Thumbprint', 'AB12']),
  ]);
  assert.match(short, /MIZAN_ETA_SIGNER_TOKEN/);
  assert.match(mistyped, /40 hexadecimal digits/);
  assert.match(incomplete, /40 hexadecimal digits/);
});
