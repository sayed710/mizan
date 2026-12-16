// Confirmation email of validated deliveries: queued by the model, sent once by the server with the slip attached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import '../src/models/index.js';
import { models } from '../src/models/index.js';
import { create, read, search, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { today } from '../src/models/common.js';
import { deliveryEmail, hasDeliveryMails, sendDeliveryMails } from './deliveryMail.js';
import { startServer } from './test-server.js';

const pick = (db, id) => read(db, 'stock.picking', id);
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, pick(db, id), undefined, { backorder: true }).db;
const add = (db, model, vals) => create(db, model, vals);

/** A customer, a stocked product and a delivery of it ready to validate. */
function env({ on = true, partner = {}, picking = {} } = {}) {
  let db = write(seed(), 'res.company', 1, { stock_move_email_validation: on });
  const customer = add(db, 'res.partner', { name: 'Nile Buyer', email: 'buyer@nile.test', ...partner });
  const product = add(customer.db, 'product', { name: 'Desk <b>', type: 'goods', cost: 5 });
  const receipt = add(product.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: customer.id, move_ids: [{ product_id: product.id, qty: 10 }] });
  db = validate(receipt.db, receipt.id);
  const out = add(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', partner_id: customer.id, move_ids: [{ product_id: product.id, qty: 4 }], ...picking });
  return { db: out.db, id: out.id, customer: customer.id, product: product.id, receipt: receipt.id };
}
function storeOf(db) {
  const seen = [];
  return { seen, get: () => db, commit: (next) => { db = applyDiff(db, diffDb(db, next), { author: 'Scheduler', isAdmin: true }); seen.push(next); } };
}
const cfg = { host: 'smtp.test' };
const notes = (db, id) => db.messages.filter((m) => m.model === 'stock.picking' && m.res_id === id).map((m) => m.body);

test('only a validated delivery with an address queues an email, and only when the company asks for it', () => {
  const e = env();
  assert.equal(pick(e.db, e.receipt).delivery_email ?? null, null, 'a receipt sends nothing');
  assert.equal(pick(e.db, e.id).delivery_email ?? null, null);
  assert.equal(pick(validate(e.db, e.id), e.id).delivery_email, 'pending');
  const off = env({ on: false });
  assert.equal(pick(validate(off.db, off.id), off.id).delivery_email ?? null, null);
  const silent = env({ partner: { email: '' } });
  assert.equal(pick(validate(silent.db, silent.id), silent.id).delivery_email ?? null, null);
});

test('the email goes out once, to the contact, with the slip attached', async () => {
  const e = env({ picking: { carrier_tracking_ref: 'TR/1' } });
  const store = storeOf(validate(e.db, e.id));
  const sent = [];
  await sendDeliveryMails(cfg, store, { send: async (_cfg, mail) => { assert.equal(pick(store.get(), e.id).delivery_email, 'sending'); sent.push(mail); } });
  await sendDeliveryMails(cfg, store, { send: async (_cfg, mail) => { sent.push(mail); } });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'buyer@nile.test');
  assert.ok(sent[0].subject.includes(pick(store.get(), e.id).name));
  assert.match(sent[0].text, /Nile Buyer[\s\S]*TR\/1/);
  assert.equal(sent[0].attachments[0].content.subarray(0, 4).toString(), '%PDF');
  assert.equal(pick(store.get(), e.id).delivery_email, 'sent');
  assert.ok(notes(store.get(), e.id).includes('Confirmation email sent to buyer@nile.test'));
  assert.equal(hasDeliveryMails(store.get()), false);
});

test('a partial delivery sends one email per transfer', async () => {
  const e = env();
  const line = pick(e.db, e.id).move_ids[0];
  let db = validate(write(e.db, 'stock.picking', e.id, { move_ids: [{ ...line, quantity: 1 }] }), e.id);
  const rest = search(db, 'stock.picking').find((p) => p.backorder_id === e.id);
  assert.equal(rest.delivery_email ?? null, null, 'the backorder is not confirmed before it leaves');
  db = validate(db, rest.id);
  const sent = [];
  await sendDeliveryMails(cfg, storeOf(db), { send: async (_cfg, mail) => { sent.push(mail.subject); } });
  assert.equal(new Set(sent).size, 2);
});

test('a contact without an address uses its company, and the customer reads their own language', async () => {
  const e = env({ partner: { email: 'office@nile.test' } });
  const child = add(e.db, 'res.partner', { name: 'Warehouse Cairo', parent_id: e.customer, type: 'delivery', email: '', lang: 'ar' });
  const db = validate(write(child.db, 'stock.picking', e.id, { partner_id: child.id }), e.id);
  const mail = await deliveryEmail(db, pick(db, e.id));
  assert.equal(mail.to, 'office@nile.test');
  assert.match(mail.text, /تم شحن/);
  assert.match(mail.html, /dir="rtl"/);
});

test('names and tracking links cannot inject markup', async () => {
  const e = env({ partner: { name: '<img src=x>' } });
  const carrier = (url) => {
    const c = add(e.db, 'delivery.carrier', { name: 'Courier', tracking_url: url });
    return write(c.db, 'stock.picking', e.id, { carrier_id: c.id, carrier_tracking_ref: 'A&B' });
  };
  const good = await deliveryEmail(carrier('https://track.test/{ref}'), pick(carrier('https://track.test/{ref}'), e.id));
  assert.ok(good.html.includes('href="https://track.test/A%26B"'));
  assert.ok(!good.html.includes('<img'));
  const bad = await deliveryEmail(carrier('javascript:alert(1)//{ref}'), pick(carrier('javascript:alert(1)//{ref}'), e.id));
  assert.ok(!bad.html.includes('javascript:'));
});

test('a failure, no mail server, an interrupted or an old email is reported and never repeated', async () => {
  const run = async (patch, config, send = async () => {}) => {
    const e = env();
    let db = validate(e.db, e.id);
    db = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === e.id ? { ...p, ...patch } : p)) } };
    const store = storeOf(db);
    let calls = 0;
    for (let i = 0; i < 2; i++) await sendDeliveryMails(config, store, { send: async (...args) => { calls++; return send(...args); } });
    return { state: pick(store.get(), e.id).delivery_email, calls, notes: notes(store.get(), e.id).join('\n') };
  };
  const failed = await run({}, cfg, async () => { throw new Error('550 secret-host'); });
  assert.deepEqual([failed.state, failed.calls], ['failed', 1]);
  assert.ok(!failed.notes.includes('secret-host'));
  assert.deepEqual([(await run({}, null)).state, (await run({}, null)).calls], ['failed', 0]);
  assert.equal((await run({ delivery_email: 'sending' }, cfg)).calls, 0);
  assert.equal((await run({ date_done: '2020-01-01' }, cfg)).calls, 0);
});

test('a client can neither queue an email on a finished delivery nor send one twice', () => {
  const e = env({ on: false });
  const done = validate(e.db, e.id);
  const opts = { author: 'Clerk', isAdmin: false };
  assert.throws(() => applyDiff(done, diffDb(done, write(done, 'stock.picking', e.id, { delivery_email: 'pending' })), opts), /only when a delivery is validated/);
  const on = env();
  const validated = validate(on.db, on.id);
  const synced = applyDiff(on.db, diffDb(on.db, validated), opts);
  assert.equal(pick(synced, on.id).delivery_email, 'pending');
  assert.equal(pick(synced, on.id).date_done, today());
  const sent = write(write(synced, 'stock.picking', on.id, { delivery_email: 'sending' }), 'stock.picking', on.id, { delivery_email: 'sent' });
  assert.throws(() => write(sent, 'stock.picking', on.id, { delivery_email: 'pending' }), /only when a delivery is validated/);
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

test('on the server, a delivery validated by a client reaches the mail server once and is marked as sent', async () => {
  const password = 'delivery-admin-pw';
  const dir = mkdtempSync(join(tmpdir(), 'mizan-delivery-mail-'));
  const smtp = await fakeSmtp();
  let server;
  try {
    server = await startServer({ env: { ...process.env, PORT: '0', MIZAN_DB: join(dir, 'db.sqlite'), MIZAN_ADMIN_PASSWORD: password, MIZAN_SMTP_HOST: '127.0.0.1', MIZAN_SMTP_PORT: String(smtp.port), MIZAN_SMTP_FROM: 'erp@mizan.test' } });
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
    const on = write(db, 'res.company', 1, { stock_move_email_validation: true });
    const customer = create(on, 'res.partner', { name: 'Nile Buyer', email: 'buyer@nile.test' });
    const product = create(customer.db, 'product', { name: 'Mailed desk', type: 'goods', cost: 5 });
    const sync = (from, to) => call('POST', '/api/diff', diffDb(from, to));
    let live = await sync(db, product.db);
    const receipt = create(live, 'stock.picking', { picking_type: 'incoming', state: 'ready', move_ids: [{ product_id: product.id, qty: 5 }] });
    live = await sync(live, validate(receipt.db, receipt.id));
    const { db: ready, id } = create(live, 'stock.picking', { picking_type: 'outgoing', state: 'ready', partner_id: customer.id, move_ids: [{ product_id: product.id, qty: 4 }] });
    live = await sync(live, ready);
    // The server's other jobs (payment reminders) mail the demo customers at start.
    const received = () => smtp.messages.filter((m) => m.includes('buyer@nile.test'));
    assert.equal(received().length, 0);
    await sync(live, validate(live, id));
    let saved;
    for (let i = 0; i < 100; i++) {
      saved = pick(await call('GET', '/api/db'), id);
      if (saved.delivery_email === 'sent') break;
      await new Promise((resolve) => { setTimeout(resolve, 100); });
    }
    assert.equal(saved.delivery_email, 'sent');
    assert.equal(received().length, 1);
    assert.match(received()[0], /application\/pdf/);
  } finally {
    await server?.stop();
    smtp.server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
