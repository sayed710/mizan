import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from './test-server.js';
import '../src/models/index.js';
import { create, read, write } from '../src/orm.js';
import { postMove } from '../src/models/accounting.js';
import { diffDb } from '../src/sync.js';

const signature = { name: 'signature.png', type: 'image/png', size: 70, data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAAAAAAAAAADUlEQVR4nGP4z8DQAAAEgQGAAAAAAAAAAABJRU5EAAAAAA==' };

test('employee signature and blob access follow user and invoice visibility', async () => {
  const dir = mkdtempSync(join(process.cwd(), '.sign1-access-'));
  let server;
  try {
    server = await startServer({ env: { ...process.env, PORT: '0', MIZAN_DB: join(dir, 'db.sqlite'), MIZAN_ADMIN_PASSWORD: 'sign1-admin-password', MIZAN_SECURE_COOKIE: '0' } });
    const client = () => {
      let cookie = '';
      return async (method, path, body) => {
        const res = await fetch(server.url + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'mizan', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
        cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
        return res;
      };
    };
    const admin = client(); assert.equal((await admin('POST', '/api/login', { login: 'admin', password: 'sign1-admin-password' })).status, 200);
    for (const login of ['owner', 'clerk']) assert.equal((await admin('POST', '/api/users', { login, name: login, password: 'sign1-user-password', apps: 'accounting' })).status, 201);
    let db = await (await admin('GET', '/api/db')).json();
    const updated = write(db, 'hr.employee', 2, { user_login: 'owner', sign_signature: signature });
    const saved = await admin('POST', '/api/diff', diffDb(db, updated)); assert.equal(saved.status, 200); db = await saved.json();
    const blob = read(db, 'hr.employee', 2).sign_signature.blob; assert.ok(blob);
    const owner = client(), clerk = client();
    for (const [api, login] of [[owner, 'owner'], [clerk, 'clerk']]) assert.equal((await api('POST', '/api/login', { login, password: 'sign1-user-password' })).status, 200);
    const view = async (api) => (await (await api('GET', '/api/db')).json()).records['hr.employee'].find((e) => e.id === 2);
    assert.equal((await view(owner)).sign_signature.blob, blob);
    assert.equal((await owner('GET', `/api/blob/${blob}`)).status, 200);
    assert.equal((await view(clerk)).sign_signature, undefined);
    assert.equal((await clerk('GET', `/api/blob/${blob}`)).status, 404);
    const invoice = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 1, invoice_user_id: 2, invoice_line_ids: [{ product_id: 1, qty: 1, price_unit: 10, tax: 0 }] });
    const posted = postMove(invoice.db, invoice.id, { login: 'admin', isAdmin: true });
    const response = await admin('POST', '/api/diff', diffDb(db, posted)); assert.equal(response.status, 200); db = await response.json();
    assert.equal((await clerk('GET', `/api/blob/${blob}`)).status, 404);
    const enabled = write(db, 'res.company', 1, { sign_invoice: true });
    assert.equal((await admin('POST', '/api/diff', diffDb(db, enabled))).status, 200);
    assert.equal((await view(clerk)).sign_signature, undefined);
    assert.equal((await clerk('GET', `/api/blob/${blob}`)).status, 200);
  } finally {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
