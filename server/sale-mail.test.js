// Quotation and order emails: Send by Email on every open or confirmed order, and the confirmation after a signature
// or a Confirm with a template text. No real mail leaves: a double, or a local fake server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/models/index.js';
import { models } from '../src/models/index.js';
import { create, read, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { payQuote, signQuote } from '../src/models/quoteplus.js';
import { sendDocument } from './mail.js';
import { orderPdfSpec, saleMailEvents, sendSaleMails } from './saleMail.js';
import { startServer } from './test-server.js';

const admin = { name: 'Admin', isAdmin: true };
const cfg = { host: 'smtp.test' };
const order = (db, id) => read(db, 'sale.order', id);
const press = (db, id, label) => models['sale.order'].form.buttons.find((b) => b.label === label).run(db, order(db, id)).db;
const notes = (db, id) => db.messages.filter((m) => m.model === 'sale.order' && m.res_id === id).map((m) => m.body);

function env({ partner = {}, confirmation = '', ...vals } = {}) {
  let db = seed();
  const add = (model, values) => { const out = create(db, model, values); db = out.db; return out.id; };
  const customer = add('res.partner', { name: 'Nile <Buyer>', email: 'buyer@nile.test', ...partner });
  const template = confirmation ? add('sale.order.template', { name: 'Desks', mail_template: confirmation }) : null;
  const product = add('product', { name: 'Desk', type: 'service', list_price: 50 });
  const id = add('sale.order', {
    partner_id: customer, sale_order_template_id: template, note: 'Net prices <b>only</b>',
    order_line: [{ product_id: product, qty: 2, price_unit: 50, tax: 0 }], ...vals,
  });
  return { db, id, customer };
}
function storeOf(db) {
  return { get: () => db, commit: (next) => { db = applyDiff(db, diffDb(db, next), { author: 'Scheduler', isAdmin: true }); } };
}
async function send(db, id) {
  const sent = [];
  const out = await sendDocument(cfg, db, admin, { model: 'sale.order', id }, { deliver: async (_cfg, mail) => { sent.push(mail); }, portalUrl: (o) => `https://erp.test/my/orders/${o.id}?access_token=abc` });
  assert.equal(out.status, 200, out.body.error);
  return { mail: sent[0], db: out.db };
}
/** What a save does on the server: the change is applied, then its events are mailed. */
async function saved(before, after) {
  const synced = applyDiff(before, diffDb(before, after), { author: 'Clerk', isAdmin: true });
  const store = storeOf(synced);
  const sent = [];
  await sendSaleMails(cfg, store, saleMailEvents(before, synced), { send: async (_cfg, mail) => { sent.push(mail); } });
  return { sent, db: store.get() };
}

test('a quotation goes out with the customer link, the escaped terms and a PDF, and is marked sent', async () => {
  const e = env({ client_order_ref: 'PO-9' });
  const { mail, db } = await send(e.db, e.id);
  assert.equal(mail.to, 'buyer@nile.test');
  assert.match(mail.subject, new RegExp(`Quotation ${order(db, e.id).name} \\(PO-9\\)$`));
  assert.match(mail.text, /\/my\/orders\/\d+\?access_token=abc/);
  assert.ok(mail.text.includes('Net prices <b>only</b>') && mail.text.includes('Total: 100.00'));
  assert.ok(mail.html.includes('Nile &lt;Buyer&gt;') && mail.html.includes('Net prices &lt;b&gt;only&lt;/b&gt;'));
  assert.ok(!mail.html.includes('<b>only'));
  assert.equal(mail.attachments[0].content.subarray(0, 4).toString(), '%PDF');
  assert.equal(order(db, e.id).state, 'sent');
});

test('a sent and then confirmed order can be sent again and keeps its state; the template text is used', async () => {
  const e = env({ confirmation: 'Your desks <ship> Sunday.' });
  const sent = await send(e.db, e.id);
  assert.equal(order((await send(sent.db, e.id)).db, e.id).state, 'sent');
  const confirmed = await send(press(sent.db, e.id, 'Confirm'), e.id);
  assert.equal(order(confirmed.db, e.id).state, 'sale');
  assert.match(confirmed.mail.subject, /Sales Order/);
  assert.ok(confirmed.mail.text.includes('Your desks <ship> Sunday.'));
  assert.ok(confirmed.mail.html.includes('Your desks &lt;ship&gt; Sunday.'));
  const plain = env();
  assert.match((await send(press(plain.db, plain.id, 'Confirm'), plain.id)).mail.text, /has been confirmed/);
});

test('an Arabic customer reads the mail and its PDF in Arabic, right to left', async () => {
  const e = env({ partner: { lang: 'ar' } });
  const { mail } = await send(e.db, e.id);
  assert.ok(mail.html.includes('dir="rtl"'));
  assert.ok(mail.subject.includes('عرض سعر'));
  assert.ok(mail.text.includes('جاهز للمراجعة'));
  const spec = orderPdfSpec(e.db, order(e.db, e.id));
  assert.equal(spec.lang, 'ar');
  assert.ok(spec.rows.some((r) => r.cells[0] === 'الإجمالي'));
  assert.ok(spec.rows.some((r) => r.cells[0] === 'Net prices <b>only</b>'), 'the terms are in the PDF');
});

test('the Send by Email button offers confirmed orders without writing a state', () => {
  const buttons = models['sale.order'].form.buttons.filter((b) => b.label === 'Send by Email');
  const offered = (state) => buttons.filter((b) => b.when({ state })).map((b) => b.vals);
  assert.deepEqual(offered('draft'), [{ state: 'sent' }]);
  assert.deepEqual(offered('sent'), [{ state: 'sent' }]);
  assert.deepEqual(offered('sale'), [{}]);
  assert.deepEqual(offered('cancel'), []);
});

test('a signature that confirms the order is noted and confirmed to the customer once', async () => {
  const e = env({ require_signature: true });
  const first = await saved(e.db, signQuote(e.db, e.id, { name: 'Sara', signature: 'Sara S.' }));
  assert.equal(first.sent.length, 1);
  assert.equal(first.sent[0].to, 'buyer@nile.test');
  assert.deepEqual(notes(first.db, e.id).filter((n) => /signed|Confirmation/.test(n)).sort(), ['Confirmation email sent to buyer@nile.test', 'Order signed by Sara']);
  assert.ok(orderPdfSpec(first.db, order(first.db, e.id)).rows.some((r) => r.cells[0] === 'Sara S.'), 'the PDF carries the signature');
  const again = await saved(first.db, write(first.db, 'sale.order', e.id, { note: 'changed' }));
  assert.equal(again.sent.length, 0);
});

test('a signature that still waits for payment is noted without a confirmation', async () => {
  const e = env({ require_signature: true, require_payment: true, prepayment_percent: 50 });
  const out = await saved(e.db, signQuote(e.db, e.id, { name: 'Sara', signature: 'S' }));
  assert.equal(out.sent.length, 0);
  assert.ok(notes(out.db, e.id).includes('Order signed by Sara'));
});

test('a back office Confirm mails only a template with its own text, and not for old or cancelled orders', async () => {
  const plain = env();
  assert.equal((await saved(plain.db, press(plain.db, plain.id, 'Confirm'))).sent.length, 0);
  const e = env({ confirmation: 'See you soon.' });
  const confirmed = press(e.db, e.id, 'Confirm');
  const out = await saved(e.db, confirmed);
  assert.equal(out.sent.length, 1);
  assert.ok(out.sent[0].text.includes('See you soon.'));
  assert.equal(saleMailEvents(e.db, write(confirmed, 'sale.order', e.id, { date_confirmed: '2000-01-01' })).length, 0);
  assert.equal(saleMailEvents(e.db, press(e.db, e.id, 'Cancel')).length, 0);
  // Saved by a client: the new record has no earlier row at all.
  const fresh = env({ confirmation: 'See you soon.' });
  const base = seed();
  assert.deepEqual(saleMailEvents(base, press(fresh.db, fresh.id, 'Confirm')).filter((x) => x.id === fresh.id), [{ id: fresh.id, signed: false, confirmed: true }]);
});

test('a failing mail server leaves a note on the order instead of throwing', async () => {
  const e = env({ confirmation: 'Hi.' });
  const store = storeOf(press(e.db, e.id, 'Confirm'));
  const errors = [];
  await sendSaleMails(cfg, store, saleMailEvents(e.db, store.get()), { send: async () => { throw new Error('refused'); }, onError: (x) => errors.push(x.message) });
  assert.deepEqual(errors, ['refused']);
  assert.ok(notes(store.get(), e.id).includes('The confirmation email could not be sent.'));
});

test('a back office prepayment confirms the order to the customer', async () => {
  const e = env({ require_payment: true, prepayment_percent: 50 });
  const out = await saved(e.db, payQuote(e.db, e.id, 50));
  assert.equal(order(out.db, e.id).state, 'sale');
  assert.equal(order(out.db, e.id).payment_state, undefined);
  assert.equal(out.sent.length, 1);
});

test('a note that fails neither relabels a delivered email nor stops the other orders', async () => {
  const e = env({ confirmation: 'Hi.' });
  const other = create(e.db, 'sale.order', { ...order(e.db, e.id), id: undefined, name: undefined });
  const confirmed = press(press(other.db, e.id, 'Confirm'), other.id, 'Confirm');
  const events = saleMailEvents(other.db, confirmed).map((x) => ({ ...x, signed: true }));
  const sent = [];
  const errors = [];
  const attempted = [];
  const store = { get: () => confirmed, commit: (next) => { attempted.push(next.messages.at(-1).body); throw new Error('disk full'); } };
  await sendSaleMails(cfg, store, events, { send: async (_cfg, mail) => { sent.push(mail); }, onError: (x) => errors.push(x.message) });
  assert.equal(sent.length, 2);
  assert.equal(errors.length, 4);
  assert.ok(!attempted.includes('The confirmation email could not be sent.'), attempted.join(' | '));
});

test('an order cancelled before the send, or while its PDF is made, gets no confirmation', async () => {
  const e = env({ confirmation: 'Hi.' });
  const confirmed = press(e.db, e.id, 'Confirm');
  const events = saleMailEvents(e.db, confirmed);
  const sent = [];
  const options = { send: async (_cfg, mail) => { sent.push(mail); } };
  await sendSaleMails(cfg, storeOf(press(confirmed, e.id, 'Cancel')), events, options);
  const store = storeOf(confirmed);
  const running = sendSaleMails(cfg, store, events, options);
  store.commit(press(store.get(), e.id, 'Cancel'));
  await running;
  assert.equal(order(store.get(), e.id).state, 'cancel');
  assert.equal(sent.length, 0);
  assert.deepEqual(notes(store.get(), e.id).filter((n) => /onfirmation email/.test(n)), []);
});

/** A mail server that accepts everything and keeps each message. */
function fakeSmtp() {
  const messages = [];
  const server = net.createServer((socket) => {
    let body = null;
    let buffer = '';
    socket.on('error', () => {});
    socket.write('220 fake\r\n');
    socket.on('data', (data) => {
      buffer += data;
      for (let i; (i = buffer.indexOf('\r\n')) >= 0;) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (body) {
          if (line !== '.') { body.push(line); continue; }
          messages.push(body.join('\n'));
          body = null;
          socket.write('250 queued\r\n');
        } else if (line === 'DATA') { body = []; socket.write('354 go\r\n'); } else if (line === 'QUIT') { socket.end('221 bye\r\n'); } else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve({ server, messages, port: server.address().port })); });
}

/** A running server that mails to the fake server, with one quotation awaiting signature. */
async function onServer(publicUrl, run) {
  const password = 'sale-mail-admin-pw';
  const dir = mkdtempSync(join(tmpdir(), 'mizan-sale-mail-'));
  const smtp = await fakeSmtp();
  let server;
  try {
    server = await startServer({ env: { ...process.env, PORT: '0', MIZAN_DB: join(dir, 'db.sqlite'), MIZAN_ADMIN_PASSWORD: password, MIZAN_SMTP_HOST: '127.0.0.1', MIZAN_SMTP_PORT: String(smtp.port), MIZAN_SMTP_FROM: 'erp@mizan.test', MIZAN_PUBLIC_URL: publicUrl } });
    let cookie = '';
    const call = async (method, path, body) => {
      const res = await fetch(server.url + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'mizan', cookie }, body: body && JSON.stringify(body) });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const data = await res.json();
      assert.equal(res.status, 200, `${path}: ${data.error}`);
      return data;
    };
    await call('POST', '/api/login', { login: 'admin', password });
    const db = await call('GET', '/api/db');
    const customer = create(db, 'res.partner', { name: 'Nile Buyer', email: 'buyer@nile.test' });
    const product = create(customer.db, 'product', { name: 'Mailed desk', type: 'service', list_price: 50 });
    let live = await call('POST', '/api/diff', diffDb(db, product.db));
    const draft = create(live, 'sale.order', { partner_id: customer.id, require_signature: true, order_line: [{ product_id: product.id, qty: 2, price_unit: 50, tax: 0 }] });
    live = await call('POST', '/api/diff', diffDb(live, draft.db));
    // The server's other jobs (payment reminders) mail the demo customers at start.
    const received = () => smtp.messages.filter((m) => m.includes('buyer@nile.test'));
    await run({ server, call, received, draft, cookie: () => cookie });
  } finally {
    await server?.stop();
    smtp.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test('on the server, the sent quotation links the customer page and signing there mails the confirmation', () =>
  onServer('http://erp.mizan.test', async ({ server, call, received, draft }) => {
    await call('POST', '/api/mail/document', { model: 'sale.order', id: draft.id });
    assert.equal(received().length, 1);
    assert.match(received()[0], new RegExp(`http://erp\\.mizan\\.test/my/orders/${draft.id}\\?access_token=[a-f0-9]{64}`));
    const { url } = await call('GET', `/api/portal-link/sale.order/${draft.id}`);
    const link = new URL(url, server.url);
    await fetch(`${server.url}${link.pathname}/sign`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ access_token: link.searchParams.get('access_token'), name: 'Sara', signature: 'Sara' }) });
    let bodies = [];
    for (let i = 0; i < 100 && !bodies.includes('Confirmation email sent to buyer@nile.test'); i++) {
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      bodies = notes(await call('GET', '/api/db'), draft.id);
    }
    assert.ok(bodies.includes('Order signed by Sara'), bodies.join(' | '));
    assert.equal(received().length, 2);
    assert.match(received()[1], /has been confirmed[\s\S]*application\/pdf/);
  }));

test('without a public address, a forged Host header never reaches the customer email', () =>
  onServer('', async ({ server, received, draft, cookie }) => {
    const status = await new Promise((resolve, reject) => {
      const headers = { host: 'evil.test', cookie: cookie(), 'content-type': 'application/json', 'x-requested-with': 'mizan' };
      const req = request(`${server.url}/api/mail/document`, { method: 'POST', headers }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      req.end(JSON.stringify({ model: 'sale.order', id: draft.id }));
    });
    assert.equal(status, 200);
    assert.equal(received().length, 1);
    assert.match(received()[0], /ready for review[\s\S]*application\/pdf/);
    assert.doesNotMatch(received()[0], /evil\.test|access_token|\/my\/orders\//);
  }));
