// Confirmation text of validated deliveries (Odoo stock_sms): queued by the model, sent once by the server through the
// SMS campaign queue. No test reaches an SMS provider: the gateway is replaced by `send`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/models/index.js';
import { models } from '../src/models/index.js';
import { create, read, write } from '../src/orm.js';
import { seed } from '../src/seed.js';
import { applyDiff, diffDb } from '../src/sync.js';
import { today } from '../src/models/common.js';
import { deliverySmsText, queuedDeliverySms } from '../src/models/delivery-sms.js';
import { queueSms } from '../src/models/sms.js';
import { hasDeliverySms, sendDeliverySms } from './deliverySms.js';
import { ensureMainWarehouse } from '../src/models/warehouse.js';

const pick = (db, id) => read(db, 'stock.picking', id);
const validate = (db, id) => models['stock.picking'].form.buttons.find((b) => b.label === 'Validate').run(db, pick(db, id), undefined, { backorder: true }).db;
const add = (db, model, vals) => create(db, model, vals);
const ENV = { MIZAN_TWILIO_SID: 'AC-test', MIZAN_TWILIO_TOKEN: 'token', MIZAN_TWILIO_FROM: '+15550000000' };

/** A customer with a phone, a stocked product and a delivery of it ready to validate. */
function env({ on = true, company = {}, partner = {}, picking = {} } = {}) {
  let db = write(seed(), 'res.company', 1, { stock_text_confirmation: on, ...company });
  const customer = add(db, 'res.partner', { name: 'Nile Buyer', phone: '+20 100 123 4567', ...partner });
  const product = add(customer.db, 'product', { name: 'Desk', type: 'goods', cost: 5 });
  const receipt = add(product.db, 'stock.picking', { picking_type: 'incoming', state: 'ready', partner_id: customer.id, move_ids: [{ product_id: product.id, qty: 10 }] });
  db = validate(receipt.db, receipt.id);
  const out = add(db, 'stock.picking', { picking_type: 'outgoing', state: 'ready', partner_id: customer.id, move_ids: [{ product_id: product.id, qty: 4 }], ...picking });
  return { db: out.db, id: out.id, customer: customer.id, product: product.id, receipt: receipt.id };
}
function storeOf(db) {
  return { get: () => db, commit: (next) => { db = applyDiff(db, diffDb(db, next), { author: 'Scheduler', isAdmin: true }); } };
}
const notes = (db, id) => db.messages.filter((m) => m.model === 'stock.picking' && m.res_id === id).map((m) => m.body);
const recorder = () => {
  const sent = [];
  return { sent, send: async (_env, to, body) => { sent.push({ to, body }); } };
};

test('only a validated delivery to a customer with a number queues a text, and only when the company asks for it', () => {
  const e = env();
  const company = models['res.company'].fields;
  assert.deepEqual([company.stock_text_confirmation.default, company.stock_confirmation_type.default], [false, 'sms']);
  assert.equal(pick(e.db, e.receipt).delivery_sms ?? null, null, 'a receipt sends nothing');
  assert.equal(pick(validate(e.db, e.id), e.id).delivery_sms, 'pending');
  const off = env({ on: false });
  assert.equal(pick(validate(off.db, off.id), off.id).delivery_sms ?? null, null);
  const silent = env({ partner: { phone: '' } });
  assert.equal(pick(validate(silent.db, silent.id), silent.id).delivery_sms ?? null, null);
  // A number too short to text is no number (as SMS campaigns judge it).
  const short = env({ partner: { phone: '1234' } });
  assert.equal(pick(validate(short.db, short.id), short.id).delivery_sms ?? null, null);
  // The email and the text are separate settings.
  const both = env({ company: { stock_move_email_validation: true }, partner: { email: 'buyer@nile.test' } });
  assert.deepEqual(['delivery_email', 'delivery_sms'].map((k) => pick(validate(both.db, both.id), both.id)[k]), ['pending', 'pending']);
  assert.deepEqual(queuedDeliverySms(e.db, { ...pick(e.db, e.id), picking_type: 'internal' }), {});
});

test('the text goes out once, through a hidden SMS campaign, and the delivery records it', async () => {
  const e = env({ picking: { origin: 'S00042', carrier_tracking_ref: 'TR-9' } });
  const store = storeOf(validate(e.db, e.id));
  assert.equal(hasDeliverySms(store.get()), true);
  const gateway = recorder();
  await sendDeliverySms(ENV, store, { send: gateway.send });
  await sendDeliverySms(ENV, store, { send: gateway.send });
  const company = read(store.get(), 'res.company', 1).name;
  assert.deepEqual(gateway.sent, [{ to: '+201001234567', body: `${company}: We are glad to inform you that your order n° S00042 has been shipped. Your tracking reference is TR-9.` }]);
  assert.equal(pick(store.get(), e.id).delivery_sms, 'sent');
  assert.ok(notes(store.get(), e.id).includes('Confirmation SMS sent to +201001234567'));
  assert.equal(hasDeliverySms(store.get()), false);
  const campaign = store.get().records['sms.campaign'].find((c) => c.delivery_picking_id === e.id);
  assert.equal(campaign.stage_id, 'sent');
  const trace = store.get().records['sms.trace'].find((t) => t.campaign_id === campaign.id);
  assert.deepEqual([trace.state, trace.phone, trace.res_id], ['sent', '+201001234567', e.customer]);
  // Delivery confirmations stay out of the SMS Marketing campaigns.
  const { menusFor } = await import('../src/models/index.js');
  const leaf = menusFor('sms').find((m) => m.key === 'campaigns');
  assert.equal(leaf.domain(campaign), false);
});

test('the company template is rendered on the transfer; without one the customer reads the default in their language', () => {
  const e = env({ partner: { lang: 'ar' }, picking: { origin: 'S7' } });
  const done = validate(e.db, e.id);
  assert.equal(deliverySmsText(done, pick(done, e.id)).split(': ').slice(1).join(': '), 'يسعدنا إبلاغك بأنه تم شحن طلبك رقم S7.');
  assert.match(deliverySmsText(done, { ...pick(done, e.id), origin: '' }), /يسعدنا إبلاغك بأنه تم شحن طلبك\.$/);
  const tpl = add(done, 'sms.template', { name: 'Shipped', model: 'stock.picking', body: 'Hi {{ object.partner_id.name }}, {{ object.origin }} left {{ object.company_id.name }}' });
  const templated = write(tpl.db, 'res.company', 1, { stock_sms_confirmation_template_id: tpl.id });
  assert.equal(deliverySmsText(templated, pick(templated, e.id)), `Hi Nile Buyer, S7 left ${read(templated, 'res.company', 1).name}`);
  // The template field offers transfer templates only.
  const domain = models['res.company'].fields.stock_sms_confirmation_template_id.domain;
  assert.deepEqual([domain({ model: 'stock.picking' }), domain({ model: 'res.partner' })], [true, false]);
});

test('a failure, no SMS gateway, a blacklisted number or an old delivery is reported and never repeated', async () => {
  const run = async (patch, envVars, send = async () => {}, extra = (db) => db) => {
    const e = env();
    let db = extra(validate(e.db, e.id));
    db = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === e.id ? { ...p, ...patch } : p)) } };
    const store = storeOf(db);
    let calls = 0;
    for (let i = 0; i < 2; i++) await sendDeliverySms(envVars, store, { send: async (...args) => { calls++; return send(...args); } });
    return { state: pick(store.get(), e.id).delivery_sms, calls, notes: notes(store.get(), e.id).join('\n') };
  };
  const failed = await run({}, ENV, async () => { throw new Error('21211 secret-account'); });
  assert.deepEqual([failed.state, failed.calls], ['failed', 1]);
  assert.ok(!failed.notes.includes('secret-account'));
  const unconfigured = await run({}, {});
  assert.deepEqual([unconfigured.state, unconfigured.calls], ['failed', 0]);
  assert.match(unconfigured.notes, /not configured/);
  const old = await run({ date_done: '2020-01-01' }, ENV);
  assert.deepEqual([old.state, old.calls], ['failed', 0]);
  const banned = await run({}, ENV, undefined, (db) => add(db, 'phone.blacklist', { number: '+201001234567', reason: 'Replied STOP' }).db);
  assert.deepEqual([banned.state, banned.calls], ['failed', 0]);
  // Started before a restart without a campaign: reported, not sent.
  const orphan = await run({ delivery_sms: 'sending' }, ENV);
  assert.deepEqual([orphan.state, orphan.calls], ['failed', 0]);
});

test('a text interrupted by a restart is finished when it never reached the gateway, and reported when it may have', async () => {
  const e = env();
  // The campaign was queued and the delivery marked as started, then the server stopped before sending: the next run sends it.
  const done = validate(e.db, e.id);
  const made = create(done, 'sms.campaign', { name: 'Delivery confirmation', mailing_model: 'res.partner', body: deliverySmsText(done, pick(done, e.id)), delivery_picking_id: e.id });
  const queued = queueSms(made.db, read(made.db, 'sms.campaign', made.id), { partnerId: e.customer });
  const store = storeOf(write(queued, 'stock.picking', e.id, { delivery_sms: 'sending' }));
  let calls = 0;
  await sendDeliverySms(ENV, store, { send: async () => { calls++; } });
  assert.deepEqual([pick(store.get(), e.id).delivery_sms, calls], ['sent', 1]);
  // An attempt that may have reached the gateway is reported as uncertain and not sent again.
  const again = env();
  const s2 = storeOf(validate(again.db, again.id));
  let attempts = 0;
  const made2 = create(s2.get(), 'sms.campaign', { name: 'Delivery confirmation', mailing_model: 'res.partner', body: 'Shipped', delivery_picking_id: again.id });
  const queued2 = queueSms(made2.db, read(made2.db, 'sms.campaign', made2.id), { partnerId: again.customer });
  const trace = queued2.records['sms.trace'].find((t) => t.campaign_id === made2.id);
  s2.commit(write(write(queued2, 'sms.trace', trace.id, { attempted_at: new Date().toISOString(), delivery_pending: false }), 'stock.picking', again.id, { delivery_sms: 'sending' }));
  await sendDeliverySms(ENV, s2, { send: async () => { attempts++; } });
  assert.equal(attempts, 0);
  assert.equal(pick(s2.get(), again.id).delivery_sms, 'failed');
  assert.match(notes(s2.get(), again.id).join('\n'), /may not have reached the customer/);
});

test('a client can neither queue a text on a finished delivery nor send one twice', () => {
  const e = env({ on: false });
  const done = validate(e.db, e.id);
  const opts = { author: 'Clerk', isAdmin: false };
  assert.throws(() => applyDiff(done, diffDb(done, write(done, 'stock.picking', e.id, { delivery_sms: 'pending' })), opts), /confirmation SMS is sent only when a delivery is validated/);
  const on = env();
  const validated = validate(on.db, on.id);
  const synced = applyDiff(on.db, diffDb(on.db, validated), opts);
  assert.equal(pick(synced, on.id).delivery_sms, 'pending');
  assert.equal(pick(synced, on.id).date_done, today());
  const sent = write(write(synced, 'stock.picking', on.id, { delivery_sms: 'sending' }), 'stock.picking', on.id, { delivery_sms: 'sent' });
  assert.throws(() => write(sent, 'stock.picking', on.id, { delivery_sms: 'pending' }), /only when a delivery is validated/);
  // Only administrators change the company setting over sync.
  assert.throws(() => applyDiff(on.db, diffDb(on.db, write(on.db, 'res.company', 1, { stock_text_confirmation: false })), opts));
});

test("a delivery of another company is texted under that company: its campaign and trace are not company 1's", async () => {
  const e = env();
  const second = add(validate(e.db, e.id), 'res.company', { name: 'Delta Trading' });
  let db = ensureMainWarehouse(second.db, second.id);
  // The validated delivery as it would be in the second company (its operation type and places).
  const type = db.records['stock.picking.type'].find((t) => t.company_id === second.id && t.code === 'outgoing');
  const wh = read(db, 'stock.warehouse', type.warehouse_id);
  const patch = { company_id: second.id, picking_type_id: type.id, location_id: wh.lot_stock_id, location_dest_id: type.default_location_dest_id ?? null };
  db = { ...db, records: { ...db.records, 'stock.picking': db.records['stock.picking'].map((p) => (p.id === e.id ? { ...p, ...patch } : p)) } };
  const store = storeOf(db);
  const gateway = recorder();
  await sendDeliverySms(ENV, store, { send: gateway.send });
  assert.equal(gateway.sent.length, 1);
  assert.equal(pick(store.get(), e.id).delivery_sms, 'sent');
  const campaign = store.get().records['sms.campaign'].find((c) => c.delivery_picking_id === e.id);
  const trace = store.get().records['sms.trace'].find((t) => t.campaign_id === campaign.id);
  assert.deepEqual([campaign.company_id, trace.company_id], [second.id, second.id]);
});
