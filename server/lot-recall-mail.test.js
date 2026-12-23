import '../src/models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { create, read, search, write } from '../src/orm.js';
import { models, modelsForApps } from '../src/models/index.js';
import { seed } from '../src/seed.js';
import { diffDb } from '../src/sync.js';
import { ensureMainWarehouse } from '../src/models/warehouse.js';
import { lotRecallWizard, runLotRecall } from '../src/models/lot-recall.js';
import { sendDocument } from './mail.js';
import { startServer as spawnTestServer } from './test-server.js';

const admin = { name: 'Admin', isAdmin: true };
const PASSWORD = 'lot-recall-admin-pw';
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, read(db, 'stock.picking', id)).db;
const notes = (db, model, id) => db.messages.filter((m) => m.model === model && m.res_id === id && /recall/i.test(m.body)).map((m) => m.body);

/** A lot delivered to Nile Furniture and to Sara Hassan. */
function deliveredLot(base = seed()) {
  let db = ensureMainWarehouse(base);
  db = write(db, 'res.company', 1, { email: 'quality@mizan.example' });
  const w = search(db, 'stock.warehouse', { includeArchived: true }).find((x) => (x.company_id ?? 1) === 1);
  const p = create(db, 'product', { name: 'Baby formula', type: 'goods', tracking: 'lot', cost: 5 });
  db = p.db;
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: p.id, qty: 10, lot_name: 'L-RECALL' }] });
  db = validate(rec.db, rec.id);
  const out = (partner) => {
    const d = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: partner, state: 'ready', move_ids: [{ product_id: p.id, qty: 1, lot_name: 'L-RECALL' }] });
    db = validate(d.db, d.id);
    return d.id;
  };
  const d1 = out(1);
  const d2 = out(3);
  return { db, lot: search(db, 'stock.lot').find((l) => l.name === 'L-RECALL'), d1, d2 };
}

const payload = (db, lot, values = {}) => {
  const rec = read(db, 'stock.lot', lot.id);
  const spec = lotRecallWizard(db, rec);
  const vals = Object.fromEntries(spec.fields.map((f) => [f.name, f.default ?? null]));
  return runLotRecall(db, rec, { ...vals, ...values }).emailPayloads[lot.id];
};

test('the server sends one recall email per chosen delivery, to its contact, and notes it on the delivery and the lot', async () => {
  const { db, lot, d1, d2 } = deliveredLot();
  const sent = [];
  const deliver = async (_cfg, mail) => { sent.push(mail); };
  const out = await sendDocument({}, db, admin, { model: 'stock.lot', id: lot.id, send: payload(db, lot) }, { deliver });
  assert.equal(out.status, 200, JSON.stringify(out.body));
  assert.deepEqual(sent.map((m) => [m.to, m.replyTo]), [['sales@nilefurniture.example', 'quality@mizan.example'], ['sara.h@mail.example', 'quality@mizan.example']]);
  const [first, second] = [read(db, 'stock.picking', d1), read(db, 'stock.picking', d2)];
  assert.equal(sent[0].subject, `Product recall for Delivery ${first.name}`);
  assert.match(sent[1].text, /^Dear Sara Hassan\n/);
  assert.match(sent[1].text, /Baby formula/);
  assert.match(sent[1].text, /L-RECALL/);
  assert.match(sent[1].html, /white-space:pre-line/);
  assert.deepEqual(notes(out.db, 'stock.picking', d1), ['Product recall email sent to sales@nilefurniture.example for lot/serial number L-RECALL']);
  assert.deepEqual(notes(out.db, 'stock.picking', d2), ['Product recall email sent to sara.h@mail.example for lot/serial number L-RECALL']);
  assert.deepEqual(notes(out.db, 'stock.lot', lot.id), [`Product recall email sent to sales@nilefurniture.example (${first.name}), sara.h@mail.example (${second.name})`]);
  assert.equal(out.body.message, undefined);

  // Only the chosen deliveries.
  sent.length = 0;
  const one = await sendDocument({}, db, admin, { model: 'stock.lot', id: lot.id, send: payload(db, lot, { picking_ids: [d2] }) }, { deliver });
  assert.equal(one.status, 200);
  assert.deepEqual(sent.map((m) => m.to), ['sara.h@mail.example']);
});

test('the server refuses a recall without a choice, of another lot\'s delivery, or to a contact without email, before sending anything', async () => {
  const { db, lot, d1, d2 } = deliveredLot();
  const sent = [];
  const deliver = async (_cfg, mail) => { sent.push(mail); };
  const good = payload(db, lot);
  const call = (send, user = admin, at = db) => sendDocument({}, at, user, { model: 'stock.lot', id: lot.id, send }, { deliver });
  assert.deepEqual([(await call(null)).status, (await call(null)).body.error], [400, 'Select at least one delivery']);
  assert.equal((await call({ ...good, picking_ids: [] })).body.error, 'Select at least one delivery');
  const receipt = search(db, 'stock.picking').find((p) => p.picking_type === 'incoming');
  assert.equal((await call({ ...good, picking_ids: [d1, receipt.id] })).body.error, 'Only deliveries of this lot/serial number can be recalled');
  assert.equal((await call({ ...good, subject: '' })).body.error, 'Enter a subject');
  assert.equal((await call({ ...good, body: ' ' })).body.error, 'Enter the email body');
  const noMail = write(db, 'res.partner', 3, { email: '' });
  assert.equal((await call(good, admin, noMail)).body.error, 'The customer has no email address');
  // A sender who may read lots but not transfers cannot reach the deliveries.
  const readable = new Set(['stock.lot', 'res.partner']);
  const limited = await sendDocument({}, db, { name: 'Lots only', isAdmin: false }, { model: 'stock.lot', id: lot.id, send: good }, { deliver, readable });
  assert.equal(limited.body.error, 'Only deliveries of this lot/serial number can be recalled');
  assert.equal((await sendDocument({}, db, { name: 'No lots', isAdmin: false }, { model: 'stock.lot', id: lot.id, send: good }, { deliver, readable: new Set(['stock.picking']) })).status, 403);
  assert.deepEqual(sent, [], 'nothing was sent');
  assert.ok(modelsForApps(['inventory']).has('stock.lot'));
  void d2;
});

test('when the mail server refuses some recall emails, the ones sent are recorded and the rest reported', async () => {
  const { db, lot, d1, d2 } = deliveredLot();
  const deliver = async (_cfg, mail) => { if (mail.to === 'sales@nilefurniture.example') throw new Error('SMTP 550: mailbox unavailable'); };
  const out = await sendDocument({}, db, admin, { model: 'stock.lot', id: lot.id, send: payload(db, lot) }, { deliver });
  const [first, second] = [read(db, 'stock.picking', d1), read(db, 'stock.picking', d2)];
  assert.equal(out.status, 200);
  assert.equal(out.body.message, `Recall email sent for 1 of 2 deliveries. Not sent: ${first.name}`);
  assert.deepEqual(notes(out.db, 'stock.picking', d1), []);
  assert.deepEqual(notes(out.db, 'stock.picking', d2), ['Product recall email sent to sara.h@mail.example for lot/serial number L-RECALL']);
  assert.deepEqual(notes(out.db, 'stock.lot', lot.id), [
    `Product recall email sent to sara.h@mail.example (${second.name})`,
    `Product recall email not sent to sales@nilefurniture.example (${first.name}): SMTP 550: mailbox unavailable`,
  ]);
  // Each refused delivery keeps its own reason.
  const withThird = create(db, 'stock.picking', { ...second, id: undefined, name: undefined, state: 'ready', move_ids: second.move_ids.map(({ product_id, qty, lot_name }) => ({ product_id, qty, lot_name })), partner_id: 2 });
  const three = validate(withThird.db, withThird.id);
  const refuse = { 1: 'SMTP 550: mailbox unavailable', 3: 'SMTP 552: mailbox full' };
  const reasons = Object.fromEntries(Object.entries(refuse).map(([id, reason]) => [read(three, 'res.partner', Number(id)).email, reason]));
  const mixed = await sendDocument({}, three, admin, { model: 'stock.lot', id: lot.id, send: payload(three, lot) }, { deliver: async (_cfg, mail) => { if (reasons[mail.to]) throw new Error(reasons[mail.to]); } });
  assert.equal(notes(mixed.db, 'stock.lot', lot.id)[1], `Product recall email not sent to sales@nilefurniture.example (${first.name}): SMTP 550: mailbox unavailable; sara.h@mail.example (${second.name}): SMTP 552: mailbox full`);
  // When none goes out the error stops the send and nothing is recorded.
  await assert.rejects(sendDocument({}, db, admin, { model: 'stock.lot', id: lot.id, send: payload(db, lot) }, { deliver: async () => { throw new Error('SMTP down'); } }), /SMTP down/);
});

test('a recall that went out but could not be recorded is reported as delivered', async () => {
  const { db, lot } = deliveredLot();
  const good = payload(db, lot);
  // The notes are accepted before the send and refused after it.
  let sent = 0;
  const writeOptions = { get allowed() { if (sent) throw new Error('No access to stock.lot'); return undefined; } };
  await assert.rejects(
    sendDocument({}, db, admin, { model: 'stock.lot', id: lot.id, send: good }, { writeOptions, deliver: async () => { sent += 1; } }),
    (err) => err.delivered === true && /No access to stock\.lot/.test(err.message),
  );
  assert.equal(sent, 2);
});

/** Minimal SMTP server accepting every message. */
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
        if (inData) { if (line === '.') { inData = false; s.write('250 queued\r\n'); } else seen.push(line); continue; }
        seen.push(line);
        if (line.startsWith('EHLO')) s.write('250 fake\r\n');
        else if (line.startsWith('MAIL') || line.startsWith('RCPT')) s.write('250 ok\r\n');
        else if (line === 'DATA') { inData = true; s.write('354 go\r\n'); } else if (line === 'QUIT') { s.write('221 bye\r\n'); s.end(); }
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, seen, cfg: { host: '127.0.0.1', port: server.address().port, from: 'erp@mizan.example' } })));
}

const client = (url) => {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json', 'x-requested-with': 'mizan', cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, body: await res.json().catch(() => null) };
  };
};

test('the recall email goes out through /api/mail/document and is noted on the stored lot and deliveries', async () => {
  const { server, seen, cfg } = await fakeSmtp();
  const dir = mkdtempSync(join(tmpdir(), 'mizan-lot-recall-'));
  let started = null;
  try {
    started = await spawnTestServer({ env: { ...process.env, PORT: '0', MIZAN_DB: join(dir, 'db.sqlite'), MIZAN_ADMIN_PASSWORD: PASSWORD, MIZAN_SMTP_HOST: cfg.host, MIZAN_SMTP_PORT: String(cfg.port), MIZAN_SMTP_FROM: cfg.from } });
    const api = client(started.url);
    assert.equal((await api('POST', '/api/login', { login: 'admin', password: PASSWORD })).status, 200);
    const sync = async (from, to) => {
      const res = await api('POST', '/api/diff', diffDb(from, to));
      assert.equal(res.status, 200, res.body?.error);
      return res.body;
    };
    const { body: stored } = await api('GET', '/api/db');
    const w = search(stored, 'stock.warehouse', { includeArchived: true }).find((x) => (x.company_id ?? 1) === 1);
    const product = create(write(stored, 'res.company', 1, { email: 'quality@mizan.example' }), 'product', { name: 'Baby formula', type: 'goods', tracking: 'lot', cost: 5 });
    let live = await sync(stored, product.db);
    const receipt = create(live, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: product.id, qty: 10, lot_name: 'L-RECALL' }] });
    live = await sync(live, receipt.db);
    live = await sync(live, validate(live, receipt.id));
    for (const partner of [1, 3]) {
      const out = create(live, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: partner, state: 'ready', move_ids: [{ product_id: product.id, qty: 1, lot_name: 'L-RECALL' }] });
      live = await sync(live, out.db);
      live = await sync(live, validate(live, out.id));
    }
    const { body: fresh } = await api('GET', '/api/db');
    const savedLot = fresh.records['stock.lot'].find((l) => l.name === 'L-RECALL');
    const picks = fresh.records['stock.picking'].filter((p) => p.picking_type === 'outgoing' && p.state === 'done' && (p.move_ids ?? []).some((m) => m.lot_name === 'L-RECALL'));
    assert.equal(picks.length, 2);
    const res = await api('POST', '/api/mail/document', { model: 'stock.lot', id: savedLot.id, send: payload(fresh, savedLot) });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(seen.includes('RCPT TO:<sales@nilefurniture.example>'));
    assert.ok(seen.includes('RCPT TO:<sara.h@mail.example>'));
    assert.ok(seen.some((l) => l.startsWith('Subject:') && l.includes('Product recall for Delivery')));
    assert.ok(seen.some((l) => l === 'Reply-To: quality@mizan.example'));
    const { body: after } = await api('GET', '/api/db');
    assert.ok(after.messages.some((m) => m.model === 'stock.lot' && m.res_id === savedLot.id && /^Product recall email sent to /.test(m.body)));
    for (const p of picks) assert.ok(after.messages.some((m) => m.model === 'stock.picking' && m.res_id === p.id && /for lot\/serial number L-RECALL$/.test(m.body)));
  } finally {
    await started?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    server.close();
  }
});
