import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { create, read, search, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { postEntry } from '../src/models/ledger.js';
import { readRaw } from './whatsapp.js';
import { createPortal, portalUrl } from './portal.js';

/** Test fixture: set fields directly, as stored data, without the workflow rules. */
const force = (db, model, id, vals) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...vals } : r)) } });

async function fixture(t, env = {}, access = {}) {
  const sql = new DatabaseSync(':memory:');
  sql.exec('CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  const order = create(seed(), 'sale.order', { partner_id: 1, require_signature: true, option_ids: [{ product_id: 2, qty: 1, price_unit: 10, tax: 0 }], order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 0 }] });
  let db = order.db;
  const attempts = new Map();
  const services = { sql, getDb: () => db, commitDb: (next) => { db = next; },
    sessionUser: (req) => req.headers.cookie === 'staff=1' ? { name: 'Staff', apps: null } : null,
    allowedFor: () => null, clientIp: () => 'test', tooMany: (key, max = 10) => (attempts.get(key) ?? 0) >= max,
    recordFailure: (key) => attempts.set(key, (attempts.get(key) ?? 0) + 1), readRaw, env,
    securityHeaders: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'" }, ...access,
  };
  const portal = createPortal(services);
  const server = createServer(async (req, res) => {
    try { if (!await portal.handle(req, res)) { res.writeHead(404); res.end(); } }
    catch { res.writeHead(500); res.end(); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); sql.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const url = portal.portalUrl('sale.order', read(db, 'sale.order', order.id));
  // Windows can assign a browser-blocked ephemeral port (e.g. 6000); Node HTTP has no browser port blacklist.
  const get = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const text = body?.toString();
    const req = request(base + path, { method, headers: { ...headers, ...(text == null ? {} : { 'Content-Length': Buffer.byteLength(text) }) } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(text);
  });
  const post = (action, vals = {}, headers = {}) => get(`/my/orders/${order.id}/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams({ access_token: new URL(url, base).searchParams.get('access_token'), ...vals }) });
  return { sql, services, portal, id: order.id, url, get, post, db: () => db, set: (next) => { db = next; } };
}

test('HMAC links persist across handler creation and reject missing, tampered and other-record tokens', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.get(f.url)).status, 200);
  assert.equal((await f.get(`/my/orders/${f.id}`)).status, 404);
  assert.equal((await f.get(f.url + '0')).status, 404);
  const other = create(f.db(), 'sale.order', { partner_id: 1 });
  f.set(other.db);
  assert.equal((await f.get(f.url.replace(`/orders/${f.id}?`, `/orders/${other.id}?`))).status, 404);
  const secret = f.sql.prepare("SELECT value FROM kv WHERE key = 'portal_secret'").get().value;
  assert.equal(portalUrl(secret, 'sale.order', read(f.db(), 'sale.order', f.id)), f.url);
  assert.equal(createPortal(f.services).portalUrl('sale.order', read(f.db(), 'sale.order', f.id)), f.url);
  assert.ok(!JSON.stringify(f.db()).includes(secret));
  f.set(write(f.db(), 'sale.order', f.id, { partner_id: 2 }));
  assert.equal((await f.get(f.url)).status, 404, 'changing the customer revokes the previous link');
});

test('signing confirms a quote without altering the original db and repeat signing is refused', async (t) => {
  const f = await fixture(t);
  const before = f.db();
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' })).status, 303);
  assert.equal(read(before, 'sale.order', f.id).state, 'draft');
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'sale');
  assert.equal(read(f.db(), 'sale.order', f.id).signed_by, 'Sara');
  assert.equal((await f.post('sign', { name: 'Other', signature: 'Other' })).status, 303);
  assert.equal(read(f.db(), 'sale.order', f.id).signed_by, 'Sara');
});

test('options use only server-stored products and prices, and cannot be added twice', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.post('option', { option: '0', price_unit: '0' })).status, 303);
  assert.equal(read(f.db(), 'sale.order', f.id).order_line.at(-1).price_unit, 10);
  assert.equal(read(f.db(), 'sale.order', f.id).amount_total, 110);
  await f.post('option', { option: '0' });
  assert.equal(read(f.db(), 'sale.order', f.id).order_line.length, 2);
});

test('demo payment requires the environment gate, payment requirement and prior signature', async (t) => {
  for (const env of [{}, { MIZAN_DEMO_PAYMENTS: '1', NODE_ENV: 'production' }, { MIZAN_DEMO_PAYMENTS: '1', NODE_ENV: 'test' }]) {
    const f = await fixture(t, env);
    f.set(write(f.db(), 'sale.order', f.id, { require_payment: true, prepayment_percent: 50 }));
    await f.post('pay');
    assert.notEqual(read(f.db(), 'sale.order', f.id).payment_state, 'paid');
    await f.post('sign', { name: 'Sara', signature: 'Sara' });
    assert.equal(read(f.db(), 'sale.order', f.id).state, 'draft');
    const page = await (await f.get(f.url)).text();
    const allowed = env.MIZAN_DEMO_PAYMENTS === '1' && env.NODE_ENV !== 'production';
    assert.equal(page.includes('Pay with demo provider'), allowed);
    if (!allowed) assert.ok(page.includes(search(f.db(), 'payment.provider').find((p) => p.code === 'wire').pending_msg));
    await f.post('pay', { amount: '0', provider: 'other' });
    assert.equal(read(f.db(), 'sale.order', f.id).payment_state, allowed ? 'pending' : undefined, 'a deposit is not Paid');
    assert.equal(read(f.db(), 'sale.order', f.id).state, allowed ? 'sale' : 'draft');
    if (allowed) {
      assert.equal(read(f.db(), 'sale.order', f.id).amount_paid, 50);
      const payments = search(f.db(), 'account.payment').filter((p) => p.sale_id === f.id);
      assert.equal(payments.length, 1);
      assert.equal(payments[0].amount, 50);
      assert.equal(read(f.db(), 'account.move', payments[0].move_id).state, 'posted');
      const next = f.db();
      await f.post('pay');
      assert.equal(f.db(), next, 'replayed payment is not booked twice');
    }
  }
});

test('staff link endpoint refuses anonymous users and respects model access', async (t) => {
  const f = await fixture(t);
  const path = `/api/portal-link/sale.order/${f.id}`;
  assert.equal((await f.get(path)).status, 401);
  const response = await f.get(path, { headers: { Cookie: 'staff=1' } });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { url: f.url });
  for (const model of ['res.partner', 'constructor', '__proto__']) assert.equal((await f.get(`/api/portal-link/${model}/1`, { headers: { Cookie: 'staff=1' } })).status, 404);
  const restricted = await fixture(t, {}, { allowedFor: () => new Set(['res.partner']) });
  assert.equal((await restricted.get(`/api/portal-link/sale.order/${restricted.id}`, { headers: { Cookie: 'staff=1' } })).status, 403);
});

test('portal HTML escapes partner names, offers token-protected print/download and hides invoice internals', async (t) => {
  const f = await fixture(t);
  f.set(write(f.db(), 'res.partner', 1, { name: '<script>alert(1)</script>' }));
  const response = await f.get(f.url);
  const html = await response.text();
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<script>alert'));
  assert.equal(response.headers.get('x-frame-options'), 'DENY');
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const settled = postEntry(f.db(), { journal: 'BNK1', ref: 'pay', lines: [{ account: '101401', debit: 20 }, { account: '121000', credit: 20, partner_id: 1 }] });
  const invoice = create(settled.db, 'account.move', { partner_id: 1, move_type: 'out_invoice', state: 'draft', invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, tax: 0 }], amount_paid: 20, payments: [{ date: read(settled.db, 'account.move', settled.id).invoice_date, amount: 20, move_id: settled.id }] });
  f.set(force(invoice.db, 'account.move', invoice.id, { state: 'posted' }));
  const url = f.portal.portalUrl('account.move', read(f.db(), 'account.move', invoice.id));
  assert.match(await (await f.get(url)).text(), /Amount due[\s\S]*80\.00/);
  assert.equal((await f.get(url + '&print=1')).status, 200);
  const download = await f.get(url + '&download=1');
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.equal((await f.get(`/my/invoices/${invoice.id}?print=1`)).status, 404);
  f.set(force(f.db(), 'account.move', invoice.id, { move_type: 'in_invoice' }));
  assert.equal((await f.get(url)).status, 404);
});

test('cross-site posts, wrong origins, missing form tokens and oversized bodies cannot change records', async (t) => {
  const f = await fixture(t);
  const before = f.db();
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.post('sign', { access_token: '', name: 'Sara', signature: 'Sara' })).status, 404);
  assert.equal((await f.post('sign', {}, { 'Content-Type': 'application/json' })).status, 415);
  assert.equal((await f.post('sign', { signature: 's'.repeat(9000) })).status, 413);
  assert.equal(f.db(), before);
});

test('guessed tokens are limited after ten tries while a customer can keep using the page', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 10; i++) assert.equal((await f.post('sign', { access_token: 'wrong' })).status, 404);
  assert.equal((await f.post('sign', { access_token: 'wrong' })).status, 429);
  assert.equal((await f.get(`/my/orders/${f.id}?access_token=wrong`)).status, 429);
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' })).status, 303);
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'sale');
});

test('form posts from one client stop at one hundred in a window', async (t) => {
  const f = await fixture(t);
  for (let i = 0; i < 100; i++) assert.equal((await f.post('sign', { name: '', signature: '' })).status, 303);
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' })).status, 429);
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'draft');
});

test('home exposes no customer lists without an explicitly linked portal identity', async (t) => {
  const f = await fixture(t);
  const anonymous = await (await f.get('/my')).text();
  const staff = await (await f.get('/my', { headers: { Cookie: 'staff=1' } })).text();
  assert.match(anonymous, /secure link/);
  assert.ok(!staff.includes(read(f.db(), 'sale.order', f.id).name));
});

test('linked portal identities list only their customer documents and cannot mint staff links', async (t) => {
  const f = await fixture(t, {}, { sessionUser: () => ({ isPortal: true, partnerId: 1 }) });
  const other = create(f.db(), 'sale.order', { partner_id: 2, name: 'OTHER-CUSTOMER-SECRET' });
  f.set(other.db);
  const html = await (await f.get('/my')).text();
  assert.ok(html.includes(read(f.db(), 'sale.order', f.id).name));
  assert.ok(!html.includes('OTHER-CUSTOMER-SECRET'));
  assert.equal((await f.get(`/api/portal-link/sale.order/${f.id}`)).status, 403);
});

test('expired quotes and malformed signatures redirect without any mutation', async (t) => {
  const f = await fixture(t);
  for (const vals of [{ name: '', signature: 'Sara' }, { name: 'Sara', signature: '' }, { name: 'x'.repeat(121), signature: 'Sara' }]) {
    const before = f.db();
    const response = await f.post('sign', vals);
    assert.equal(response.status, 303);
    assert.match(response.headers.get('location'), /message=/);
    assert.equal(f.db(), before);
  }
  f.set(write(f.db(), 'sale.order', f.id, { validity_date: '2000-01-01' }));
  const before = f.db();
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  await f.post('option', { option: '0' });
  assert.equal(f.db(), before);
  assert.ok(!(await (await f.get(f.url)).text()).includes('Sign and accept'));
});

test('portal credit note with nonzero residual labels remaining credit and credit note date instead of amount due', async (t) => {
  const f = await fixture(t);
  const settled = postEntry(f.db(), { journal: 'BNK1', ref: 'refund-apply', lines: [{ account: '121000', debit: 20, partner_id: 1 }, { account: '101401', credit: 20 }] });
  const creditNote = create(settled.db, 'account.move', {
    partner_id: 1,
    move_type: 'out_refund',
    state: 'draft',
    invoice_date: '2026-02-01',
    invoice_date_due: '2026-03-01',
    invoice_line_ids: [{ name: 'Returned service', qty: 1, price_unit: 100, tax: 0 }],
    amount_paid: 20,
    payments: [{ date: read(settled.db, 'account.move', settled.id).invoice_date, amount: 20, move_id: settled.id }],
  });
  f.set(force(creditNote.db, 'account.move', creditNote.id, { state: 'posted' }));
  const url = f.portal.portalUrl('account.move', read(f.db(), 'account.move', creditNote.id));
  const res = await f.get(url);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /<h1>Credit Note\b/);
  assert.match(html, /Credit note date: 2026-02-01/);
  assert.doesNotMatch(html, /Due date/);
  assert.match(html, /<dt>Remaining credit<\/dt><dd>[^<]*80\.00<\/dd>/);
  assert.doesNotMatch(html, /Amount due/);
  assert.doesNotMatch(html, /Pay online/);
});

test('a quotation that does not ask for online signature cannot be signed from its link', async (t) => {
  const f = await fixture(t);
  f.set(write(f.db(), 'sale.order', f.id, { require_signature: false }));
  assert.ok(!(await (await f.get(f.url)).text()).includes('Sign and accept'));
  const before = f.db();
  assert.equal((await f.post('sign', { name: 'Sara', signature: 'Sara' })).status, 303);
  assert.equal(f.db(), before);
});

test('signed, cancelled and confirmed quotations refuse signing, paying and adding options', async (t) => {
  const f = await fixture(t, { MIZAN_DEMO_PAYMENTS: '1' });
  const open = write(f.db(), 'sale.order', f.id, { require_payment: true, prepayment_percent: 50 });
  for (const vals of [{ state: 'cancel' }, { state: 'sale' }, { signature: 'Sara', require_payment: false }]) {
    f.set(force(open, 'sale.order', f.id, vals));
    const before = f.db();
    for (const [action, body] of [['sign', { name: 'Sara', signature: 'Sara' }], ['pay', {}], ['option', { option: '0' }]]) {
      assert.equal((await f.post(action, body)).status, 303);
    }
    assert.equal(f.db(), before, JSON.stringify(vals));
    const html = await (await f.get(f.url)).text();
    assert.doesNotMatch(html, /Sign and accept|Pay with demo provider|name="option"/);
  }
});

test('the page still opens when payment is asked and there is nothing to charge yet', async (t) => {
  const f = await fixture(t, { MIZAN_DEMO_PAYMENTS: '1' });
  f.set(write(f.db(), 'sale.order', f.id, { order_line: [], require_signature: false, require_payment: true }));
  const response = await f.get(f.url);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /name="option"/);
  assert.doesNotMatch(html, /Pay with demo provider/);
  const before = f.db();
  await f.post('pay');
  assert.equal(f.db(), before);
});

test('a user who may only read the document gets no customer link', async (t) => {
  const f = await fixture(t, {}, { canWrite: (user, model) => model !== 'sale.order' });
  const response = await f.get(`/api/portal-link/sale.order/${f.id}`, { headers: { Cookie: 'staff=1' } });
  assert.equal(response.status, 403);
  assert.ok(!(await response.text()).includes('access_token'));
});

test('internal errors are logged and the customer gets a plain message', async (t) => {
  const logged = [];
  const f = await fixture(t, {}, { commitDb: () => { throw new Error('SECRET journal 700100 is misconfigured'); }, log: (...entry) => logged.push(entry) });
  const response = await f.post('sign', { name: 'Sara', signature: 'Sara' });
  assert.equal(response.status, 303);
  const location = decodeURIComponent(response.headers.get('location'));
  assert.doesNotMatch(location, /SECRET|700100/);
  assert.match(location, /could not be completed/);
  assert.match(logged[0][2].error.message, /SECRET/);
});

test('declining with a reason cancels the quotation and keeps the reason as plain text', async (t) => {
  const f = await fixture(t);
  assert.match(await (await f.get(f.url)).text(), /Decline this quotation/);
  const reason = '<script>alert(1)</script> too expensive';
  const response = await f.post('decline', { reason });
  assert.equal(response.status, 303);
  assert.doesNotMatch(response.headers.get('location'), /script/);
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'cancel');
  const note = f.db().messages.find((m) => m.model === 'sale.order' && m.res_id === f.id && m.body.includes('declined by'));
  assert.ok(note.body.endsWith(reason));
  const html = await (await f.get(f.url)).text();
  assert.doesNotMatch(html, /<script|Sign and accept|Decline this quotation/i);
  const cancelled = f.db();
  await f.post('decline', { reason: 'again' });
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  assert.equal(f.db(), cancelled);
});

test('declining is refused unless a signature is pending, the reason is sound and the token is right', async (t) => {
  const f = await fixture(t);
  const open = f.db();
  for (const vals of [{ require_signature: false }, { signature: 'Sara' }, { validity_date: '2000-01-01' }, { state: 'cancel' }, { state: 'sale' }]) {
    f.set(force(open, 'sale.order', f.id, vals));
    const before = f.db();
    await f.post('decline', { reason: 'no' });
    assert.equal(f.db(), before, JSON.stringify(vals));
  }
  f.set(open);
  await f.post('decline', { reason: '   ' });
  await f.post('decline', { reason: 'x'.repeat(1001) });
  await f.post('decline');
  assert.equal((await f.post('decline', { access_token: 'f'.repeat(64), reason: 'no' })).status, 404);
  assert.equal((await f.post('decline', { reason: 'no' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await f.get(f.url.replace('?', '/decline?'))).status, 404);
  assert.equal(f.db(), open);
});

test('a full prepayment reads paid; a later view of the confirmed order offers nothing to pay', async (t) => {
  const f = await fixture(t, { MIZAN_DEMO_PAYMENTS: '1' });
  f.set(write(f.db(), 'sale.order', f.id, { require_signature: false, require_payment: true, prepayment_percent: 100 }));
  await f.post('pay');
  assert.equal(read(f.db(), 'sale.order', f.id).payment_state, 'paid');
  assert.doesNotMatch(await (await f.get(f.url)).text(), /Pay with demo provider/);
});

test('the line table shows discount, unit, taxes, sections and notes, and its amounts add up', async (t) => {
  const f = await fixture(t);
  const inclusive = { tax: 10, tax_include: true, tax_name: 'VAT 10% included' };
  const uom = search(f.db(), 'uom.uom')[0];
  f.set(write(f.db(), 'sale.order', f.id, { order_line: [{ product_id: 1, qty: 2, price_unit: 110, discount: 10, uom_id: uom.id, ...inclusive }] }));
  let html = await (await f.get(f.url)).text();
  assert.match(html, /<th scope="col">Disc\.%<\/th><th scope="col">Taxes<\/th><th scope="col">Amount \(tax included\)<\/th>/);
  assert.ok(html.includes(`<td>2 ${uom.name}</td><td>110.00</td><td>10%</td><td>VAT 10% included</td><td>198.00</td>`), html);

  // Legacy and invoice documents carry sections and notes: they are headings, never priced rows.
  const invoice = create(f.db(), 'account.move', { partner_id: 1, move_type: 'out_invoice', invoice_line_ids: [
    { display_type: 'line_section', name: 'Hardware' },
    { name: 'Router', qty: 1, price_unit: 100, tax: 0 },
    { display_type: 'line_note', name: 'Delivered to reception' },
  ] });
  f.set(invoice.db);
  html = await (await f.get(f.portal.portalUrl('account.move', read(f.db(), 'account.move', invoice.id)))).text();
  assert.match(html, /<tr class="section"><th scope="colgroup" colspan="4">Hardware<\/th><\/tr>/);
  assert.match(html, /<tr class="note"><td colspan="4">Delivered to reception<\/td><\/tr>/);
  assert.equal((html.match(/<tr><td>/g) ?? []).length, 1);
  assert.doesNotMatch(html, /Disc\.%|>Taxes</);
});

test('an Arabic customer reads the page right to left, in Arabic, including refusals', async (t) => {
  const f = await fixture(t);
  f.set(write(f.db(), 'res.partner', 1, { lang: 'ar' }));
  const html = await (await f.get(f.url)).text();
  assert.match(html, /<html lang="ar" dir="rtl">/);
  assert.match(html, /وقّع واقبل/);
  assert.match(html, /رفض عرض السعر هذا/);
  assert.doesNotMatch(html, /Sign and accept|Valid until|Document lines|Status:/);
  const location = (await f.post('sign', { name: '', signature: '' })).headers.get('location');
  const after = await (await f.get(location)).text();
  assert.match(after, /<p role="status">أدخل اسمك وتوقيعك المكتوب<\/p>/);
});

test('an expired quotation says so and offers no action', async (t) => {
  const f = await fixture(t);
  assert.doesNotMatch(await (await f.get(f.url)).text(), /has expired/);
  f.set(write(f.db(), 'sale.order', f.id, { validity_date: '2000-01-01' }));
  const html = await (await f.get(f.url)).text();
  assert.match(html, /role="alert">This offer has expired/);
  assert.doesNotMatch(html, /<form/);
});

test('a customer view is noted once a day; staff, print and wrong links note nothing', async (t) => {
  const f = await fixture(t);
  const views = () => (f.db().messages ?? []).filter((m) => m.res_id === f.id && m.body.startsWith('Quotation viewed by customer'));
  await f.get(f.url, { headers: { Cookie: 'staff=1' } });
  await f.get(`${f.url}&print=1`);
  await f.get(`${f.url}0`);
  assert.equal(views().length, 0);
  await f.get(f.url);
  await f.get(f.url);
  assert.equal(views().length, 1);
  assert.equal(views()[0].body, `Quotation viewed by customer ${read(f.db(), 'res.partner', 1).name}`);
  f.set({ ...f.db(), messages: f.db().messages.map((m) => ({ ...m, date: '2000-01-01T00:00:00.000Z' })) });
  await f.get(f.url);
  assert.equal(views().length, 2);
});

test('lifecycle: sign, then the order page links to its delivery and its posted invoice only', async (t) => {
  const f = await fixture(t);
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'sale');
  const picking = search(f.db(), 'stock.picking').find((p) => p.sale_id === f.id);
  const invoice = create(f.db(), 'account.move', { partner_id: 1, move_type: 'out_invoice', sale_id: f.id, name: 'INV/PORTAL/1', invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, tax: 0 }] });
  f.set(invoice.db);
  let html = await (await f.get(f.url)).text();
  assert.ok(picking && html.includes(picking.name));
  assert.doesNotMatch(html, /INV\/PORTAL\/1/, 'a draft invoice is not shown');
  f.set(force(f.db(), 'account.move', invoice.id, { state: 'posted' }));
  html = await (await f.get(f.url)).text();
  const link = (label) => new RegExp(`href="([^"]+)">${label.replaceAll('/', '\\/')}<`).exec(html)[1].replaceAll('&amp;', '&');
  const invoicePage = await (await f.get(link('INV/PORTAL/1'))).text();
  assert.match(invoicePage, /INV\/PORTAL\/1/);
  const delivery = link(picking.name);
  const slip = await (await f.get(delivery)).text();
  assert.match(slip, new RegExp(`<h1>Delivery ${picking.name.replaceAll('/', '\\/')}</h1>`));
  assert.ok(slip.includes(read(f.db(), 'product', 1).name));
  assert.equal((await f.get(delivery.replace(/access_token=.*/, `access_token=${'f'.repeat(64)}`))).status, 404);
  assert.equal((await f.get(delivery.replace(`/delivery/${picking.id}`, '/delivery/999999'))).status, 404);
  // A token opens its own order's deliveries only.
  const other = create(f.db(), 'stock.picking', { picking_type: 'outgoing', partner_id: 2, move_ids: [] });
  f.set(other.db);
  assert.equal((await f.get(delivery.replace(`/delivery/${picking.id}`, `/delivery/${other.id}`))).status, 404);
});

test('an order link shows no invoice or transfer of an unrelated customer or another company', async (t) => {
  const f = await fixture(t);
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  const linked = (name, vals) => {
    const made = create(f.db(), 'account.move', { partner_id: 1, move_type: 'out_invoice', sale_id: f.id, name, invoice_line_ids: [{ name: 'Service', qty: 1, price_unit: 100, tax: 0 }] });
    f.set(force(made.db, 'account.move', made.id, { state: 'posted', ...vals }));
  };
  linked('INV/OWN');
  linked('INV/STRANGER', { partner_id: 2 });
  linked('INV/ELSEWHERE', { company_id: 2 });
  const child = create(f.db(), 'res.partner', { name: 'Billing desk', parent_id: 1, type: 'invoice' });
  f.set(child.db);
  linked('INV/CHILD', { partner_id: child.id });
  const picking = search(f.db(), 'stock.picking').find((p) => p.sale_id === f.id);
  f.set(force(f.db(), 'stock.picking', picking.id, { partner_id: 2 }));
  const html = await (await f.get(f.url)).text();
  assert.match(html, /INV\/OWN/);
  assert.match(html, /INV\/CHILD/);
  assert.doesNotMatch(html, /INV\/STRANGER|INV\/ELSEWHERE/);
  assert.ok(!html.includes(picking.name));
  assert.equal((await f.get(f.url.replace('?', `/delivery/${picking.id}?`))).status, 404);
});

test('a partly shipped delivery shows what was ordered, its backorder included', async (t) => {
  const f = await fixture(t);
  f.set(write(f.db(), 'sale.order', f.id, { order_line: [{ product_id: 1, qty: 10, price_unit: 100, tax: 0 }] }));
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  const picking = search(f.db(), 'stock.picking').find((p) => p.sale_id === f.id);
  const shipped = { ...picking, state: 'done', move_ids: picking.move_ids.map((l) => ({ ...l, qty: 4, quantity: 4 })) };
  const backorder = create(force(f.db(), 'stock.picking', picking.id, shipped), 'stock.picking', { picking_type: 'outgoing', partner_id: 1, sale_id: f.id, backorder_id: picking.id, move_ids: picking.move_ids.map((l) => ({ ...l, qty: 6, quantity: null })) });
  f.set(backorder.db);
  const slip = await (await f.get(f.url.replace('?', `/delivery/${picking.id}?`))).text();
  assert.match(slip, /<td>10<\/td><td>4<\/td>/);
});

test('taxes are named as on the printed invoice', async (t) => {
  const f = await fixture(t);
  f.set(write(f.db(), 'sale.order', f.id, { order_line: [{ product_id: 1, qty: 1, price_unit: 100, tax: 14, tax_name: 'S14 internal', tax_invoice_label: 'VAT 14%' }] }));
  const html = await (await f.get(f.url)).text();
  assert.match(html, /VAT 14%/);
  assert.doesNotMatch(html, /S14 internal/);
});

test('signing confirms a quotation whose prepayment is already covered, and waits for one that is not', async (t) => {
  const f = await fixture(t);
  const ask = (vals) => f.set(force(f.db(), 'sale.order', f.id, { require_payment: true, prepayment_percent: 50, ...vals }));
  ask({ amount_paid: 10 });
  const open = f.db();
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'draft');
  f.set(open);
  ask({ amount_paid: 50 });
  await f.post('sign', { name: 'Sara', signature: 'Sara' });
  assert.equal(read(f.db(), 'sale.order', f.id).state, 'sale');
});
