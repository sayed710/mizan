import '../src/models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffDb } from '../src/sync.js';
import { create, read, search, write } from '../src/orm.js';
import { createCompany, ensureMainCompany } from '../src/models/company.js';
import { seed } from '../src/seed.js';
import { handleApi } from './api.js';
import { startServer as spawnTestServer } from './test-server.js';

const PASSWORD = 'supplierinfo-admin-pw';

test('REST create by a company-restricted buyer keeps an explicitly shared vendor price line shared, and stamps an omitted company', () => {
  const main = ensureMainCompany(seed());
  const made = createCompany(main, { name: 'Branch', currency_id: read(main, 'res.company', 1).currency_id });
  const branch = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Branch').id;
  const product = search(made.db, 'product')[0].id;
  const user = { name: 'Buyer', login: 'buyer', isAdmin: false };
  const post = (db, body) => handleApi({ db, user, method: 'POST', path: '/api/v1/product.supplierinfo', query: new URLSearchParams(), body, companies: new Set([branch]), company: branch });
  const shared = post(made.db, { partner_id: 2, product_id: product, price: 7, company_id: null });
  assert.equal(shared.status, 201, JSON.stringify(shared.body));
  assert.equal(read(shared.db, 'product.supplierinfo', shared.body.id).company_id, null, 'shared with every company, as asked');
  const owned = post(shared.db, { partner_id: 2, product_id: product, price: 8 });
  assert.equal(owned.status, 201, JSON.stringify(owned.body));
  assert.equal(read(owned.db, 'product.supplierinfo', owned.body.id).company_id, branch, "an omitted company is the buyer's current one");
  const other = handleApi({ db: owned.db, user, method: 'POST', path: '/api/v1/purchase.order', query: new URLSearchParams(), body: { partner_id: 2, company_id: null }, companies: new Set([branch]), company: branch });
  assert.equal(other.status, 201, JSON.stringify(other.body));
  assert.equal(read(other.db, 'purchase.order', other.body.id).company_id, branch, 'other models still take the current company');
});

const client = (url) => {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'mizan', cookie },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, body: await res.json() };
  };
};

test('an administrator limited to a secondary company sees the audit of shared vendor price lines, not of lines another company owned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mizan-supplierinfo-'));
  const server = await spawnTestServer({ env: { ...process.env, PORT: '0', MIZAN_DB: join(dir, 'db.sqlite'), MIZAN_ADMIN_PASSWORD: PASSWORD } });
  try {
    const admin = client(server.url);
    await admin('POST', '/api/login', { login: 'admin', password: PASSWORD });
    const db = (await admin('GET', '/api/db')).body;
    const made = createCompany(db, { name: 'Branch', currency_id: db.records['res.company'][0].currency_id });
    const branch = made.id ?? search(made.db, 'res.company').find((c) => c.name === 'Branch').id;
    const product = search(made.db, 'product')[0].id;
    const shared = create(made.db, 'product.supplierinfo', { partner_id: 2, product_id: product, price: 7, company_id: null });
    const owned = create(shared.db, 'product.supplierinfo', { partner_id: 2, product_id: product, price: 99, company_id: 1 });
    let saved = await admin('POST', '/api/diff', diffDb(db, owned.db));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(read(saved.body, 'product.supplierinfo', shared.id).company_id, null);
    let next = write(saved.body, 'product.supplierinfo', shared.id, { price: 6 });
    next = write(next, 'product.supplierinfo', owned.id, { company_id: null });
    saved = await admin('POST', '/api/diff', diffDb(saved.body, next));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal((await admin('POST', '/api/users', { login: 'branch-admin', password: 'branch-password', isAdmin: true, companies: String(branch) })).status, 201);
    const restricted = client(server.url);
    assert.equal((await restricted('POST', '/api/login', { login: 'branch-admin', password: 'branch-password' })).status, 200);
    const rows = (await restricted('GET', '/api/audit?model=product.supplierinfo&limit=1000')).body;
    assert.ok(Array.isArray(rows), JSON.stringify(rows));
    assert.deepEqual(rows.filter((r) => r.res_id === shared.id).map((r) => r.action).sort(), ['create', 'write'], 'the shared line history is visible');
    assert.ok(rows.find((r) => r.res_id === shared.id && r.action === 'write').changes.price, 'with the price change');
    assert.ok(rows.every((r) => r.res_id !== owned.id), 'history of a line company 1 owned stays with company 1');
    // Deleting the shared line keeps its history, deletion included, visible to the company-restricted administrator.
    const gone = create(saved.body, 'product.supplierinfo', { partner_id: 2, product_id: product, price: 5, company_id: 1 });
    saved = await admin('POST', '/api/diff', diffDb(saved.body, gone.db));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    next = write(saved.body, 'product.supplierinfo', gone.id, { company_id: null });
    saved = await admin('POST', '/api/diff', diffDb(saved.body, next));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const dropped = { ...saved.body, records: { ...saved.body.records, 'product.supplierinfo': saved.body.records['product.supplierinfo'].filter((r) => r.id !== shared.id && r.id !== gone.id) } };
    saved = await admin('POST', '/api/diff', diffDb(saved.body, dropped));
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(read(saved.body, 'product.supplierinfo', shared.id), undefined, 'the shared line is deleted');
    const after = (await restricted('GET', '/api/audit?model=product.supplierinfo&limit=1000')).body;
    assert.ok(Array.isArray(after), JSON.stringify(after));
    assert.deepEqual(after.filter((r) => r.res_id === shared.id).map((r) => r.action).sort(), ['create', 'delete', 'write'], 'the deleted shared line keeps its history and its deletion');
    assert.deepEqual(after.filter((r) => r.res_id === gone.id).map((r) => r.action).sort(), ['delete'], 'a line company 1 owned before it was shared keeps only its shared-era deletion visible');
    assert.ok(after.every((r) => r.res_id !== owned.id), 'history of a line company 1 owned still stays with company 1');
  } finally {
    await server.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
