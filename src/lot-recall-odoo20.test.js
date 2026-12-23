import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { models } from './models/index.js';
import { seed } from './seed.js';
import { ensureMainWarehouse } from './models/warehouse.js';
import { returnPicking } from './models/picking.js';
import { lotDeliveryIds, lotDeliveryLines } from './models/lot-expiry.js';
import { lotRecallDeliveries, lotRecallWizard, recallMails, RECALL_DEFAULTS, runLotRecall } from './models/lot-recall.js';
import { translatePattern } from './i18n-patterns.js';

const button = (model, label) => models[model].form.buttons.find((b) => b.label === label);
const validate = (db, id) => button('stock.picking', 'Validate').run(db, read(db, 'stock.picking', id)).db;
const wh = (db) => search(db, 'stock.warehouse', { includeArchived: true }).find((w) => (w.company_id ?? 1) === 1);
const field = (spec, name) => spec.fields.find((f) => f.name === name);
const defaults = (spec) => Object.fromEntries(spec.fields.map((f) => [f.name, f.default ?? null]));

/** A lot received, then delivered to Nile Furniture twice and to Sara Hassan once. */
function deliveredLot() {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const p = create(db, 'product', { name: 'Baby formula', default_code: 'BF-1', type: 'goods', tracking: 'lot', cost: 5 });
  db = p.db;
  const rec = create(db, 'stock.picking', { picking_type_id: w.in_type_id, partner_id: 2, state: 'ready', move_ids: [{ product_id: p.id, qty: 10, lot_name: 'L-RECALL' }] });
  db = validate(rec.db, rec.id);
  const out = (partner, qty) => {
    const d = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: partner, state: 'ready', move_ids: [{ product_id: p.id, qty, lot_name: 'L-RECALL' }] });
    db = validate(d.db, d.id);
    return d.id;
  };
  const d1 = out(1, 2);
  const d2 = out(3, 1);
  const d3 = out(1, 1);
  const lot = search(db, 'stock.lot').find((l) => l.name === 'L-RECALL');
  return { db, w, product: p.id, lot, d1, d2, d3 };
}

test('recall deliveries: one entry per delivery that took the lot to a customer, with its contact, products and lots', () => {
  let { db, lot, d1, d2, d3 } = deliveredLot();
  // A return of a delivery is not a delivery.
  const ret = returnPicking(db, read(db, 'stock.picking', d2));
  db = validate(ret.db, ret.id);
  const entries = lotRecallDeliveries(db, lot);
  assert.deepEqual(entries.map((e) => [e.picking.id, e.partner_id]), [[d1, 1], [d2, 3], [d3, 1]]);
  assert.deepEqual(entries[0].products, ['[BF-1] Baby formula']);
  assert.deepEqual(entries[0].lots, ['L-RECALL']);
  // The delivery lines say where each line went; the transfers are those of lotDeliveryIds.
  assert.ok(lotDeliveryLines(db, lot).every((l) => l.usage === 'customer'));
  assert.deepEqual(lotDeliveryIds(db, lot), [d1, d2, d3]);

  const recall = button('stock.lot', 'Send Recall Email');
  assert.ok(recall, 'the lot form has a Send Recall Email button');
  assert.equal(recall.email, 'document', 'it is sent by the mail server, only once the user confirms');
  assert.equal(recall.when(read(db, 'stock.lot', lot.id), db), true);
});

test('recall deliveries need a contact and a customer or transit destination, and follow the lots produced from the lot', () => {
  let db = ensureMainWarehouse(seed());
  const w = wh(db);
  const comp = create(db, 'product', { name: 'Chip', type: 'goods', tracking: 'lot' });
  const fin = create(comp.db, 'product', { name: 'Board', type: 'goods', tracking: 'serial' });
  const transitLoc = create(fin.db, 'stock.location', { name: 'Inter-company transit', usage: 'transit', company_id: 1 });
  db = transitLoc.db;
  const loc = (usage) => search(db, 'stock.location', { includeArchived: true }).find((l) => l.usage === usage && (l.company_id ?? 1) === 1)?.id;
  const put = (model, rec) => {
    const id = (db.seq[model] ?? 0) + 1;
    db = { ...db, records: { ...db.records, [model]: [...(db.records[model] ?? []), { ...rec, id }] }, seq: { ...db.seq, [model]: id } };
    return id;
  };
  const chip = put('stock.lot', { name: 'C-1', product_id: comp.id, company_id: 1, qty: 0 });
  const board = put('stock.lot', { name: 'B-1', product_id: fin.id, company_id: 1, qty: 0 });
  put('mrp.production', { name: 'MO/1', state: 'done', company_id: 1, product_id: fin.id, lot_name: 'B-1', move_raw: [{ product_id: comp.id, lot_name: 'C-1', consumed: 1 }] });
  const delivery = put('stock.picking', { name: 'OUT/1', picking_type: 'outgoing', state: 'done', company_id: 1, partner_id: 4, location_id: w.lot_stock_id, location_dest_id: loc('customer'), move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-1' }] });
  // A delivery without a contact, and one to an internal location, cannot be recalled by email.
  put('stock.picking', { name: 'OUT/2', picking_type: 'outgoing', state: 'done', company_id: 1, location_id: w.lot_stock_id, location_dest_id: loc('customer'), move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-1' }] });
  const internalOut = put('stock.picking', { name: 'OUT/3', picking_type: 'outgoing', state: 'done', company_id: 1, partner_id: 5, location_id: w.lot_stock_id, location_dest_id: w.lot_stock_id, move_ids: [{ product_id: fin.id, qty: 1, quantity: 1, lot_name: 'B-1' }] });
  const transit = put('stock.picking', { name: 'INT/1', picking_type: 'internal', state: 'done', company_id: 1, partner_id: 6, location_id: w.lot_stock_id, location_dest_id: transitLoc.id, move_ids: [{ product_id: comp.id, qty: 1, quantity: 1, lot_name: 'C-1' }] });

  assert.ok(lotDeliveryIds(db, read(db, 'stock.lot', board)).includes(internalOut), 'an outgoing transfer is a delivery of the lot');
  assert.deepEqual(lotRecallDeliveries(db, read(db, 'stock.lot', board)).map((e) => e.picking.id), [delivery]);
  // The component lot is recalled through the board it went into: the email names the board and its serial.
  const fromChip = lotRecallDeliveries(db, read(db, 'stock.lot', chip));
  assert.deepEqual(fromChip.map((e) => e.picking.id), [delivery, transit]);
  assert.deepEqual(fromChip[0].products, ['Board']);
  assert.deepEqual(fromChip[0].lots, ['B-1']);
  assert.deepEqual(fromChip[1].lots, ['C-1']);

  // An undelivered lot has no button.
  const lone = put('stock.lot', { name: 'C-2', product_id: comp.id, company_id: 1, qty: 0 });
  assert.equal(button('stock.lot', 'Send Recall Email').when(read(db, 'stock.lot', lone), db), false);
  assert.equal(button('stock.lot', 'Send Recall Email').when({ product_id: comp.id, name: 'new' }, db), false);
});

test('the recall wizard offers the deliveries, Odoo\'s recall text and a preview, and switches template and language', () => {
  let { db, lot, d1, d2, d3 } = deliveredLot();
  db = write(db, 'res.company', 1, { email: 'quality@mizan.example' });
  const spec = lotRecallWizard(db, read(db, 'stock.lot', lot.id));
  assert.equal(spec.title, 'Send Recall Email');
  assert.equal(spec.confirmLabel, 'Send');
  const vals = defaults(spec);
  assert.deepEqual(vals.picking_ids, [d1, d2, d3]);
  assert.equal(field(spec, 'picking_ids').domain(read(db, 'stock.picking', d2)), true);
  const receipt = search(db, 'stock.picking').find((p) => p.picking_type === 'incoming');
  assert.equal(field(spec, 'picking_ids').domain(receipt), false, 'only deliveries of the lot are offered');
  assert.equal(vals.subject, RECALL_DEFAULTS.en.subject);
  assert.match(vals.body, /We would like to issue a product recall/);
  assert.deepEqual(field(spec, 'alerts').compute(vals, db), []);

  const preview = field(spec, 'preview').compute(vals, db);
  const first = read(db, 'stock.picking', d1);
  assert.ok(preview.startsWith(`Product recall for Delivery ${first.name}\n\n`), preview);
  assert.match(preview, /Dear Nile Furniture Co\./);
  assert.match(preview, /\[BF-1\] Baby formula/);
  assert.match(preview, /L-RECALL/);
  assert.match(preview, /Mizan Demo Co/);
  assert.equal(field(spec, 'preview').compute({ ...vals, picking_ids: [d2] }, db).includes('Sara Hassan'), true);
  assert.equal(field(spec, 'preview').compute({ ...vals, picking_ids: [] }, db), '');

  // Arabic text, and a saved transfer template of the lot's company; a template of another kind is not offered.
  assert.deepEqual(spec.onchange({ ...vals, lang: 'ar' }, 'lang', db), RECALL_DEFAULTS.ar);
  const tpl = create(db, 'mail.template', { name: 'Recall (short)', model: 'stock.picking', subject: 'Recall {{ object.name }}', body: 'Return {{ object.recalled_lots }}', subject_ar: 'استدعاء {{ object.name }}' });
  const other = create(tpl.db, 'mail.template', { name: 'Contact', model: 'res.partner', subject: 'x', body: 'y' });
  const foreign = create(other.db, 'mail.template', { name: 'Other company', model: 'stock.picking', subject: 'x', body: 'y', company_id: 2 });
  db = foreign.db;
  const spec2 = lotRecallWizard(db, read(db, 'stock.lot', lot.id));
  // Odoo opens on its own recall template: a saved transfer template (here any, recall or not) is never pre-selected,
  // so the built-in recall text stays the default until the user picks one (Qodo, PR #473).
  const unrelated = create(db, 'mail.template', { name: 'Delivery slip note', model: 'stock.picking', subject: 'Your delivery {{ object.name }} is on its way', body: 'Thank you for your order.' });
  const spec3 = lotRecallWizard(unrelated.db, read(unrelated.db, 'stock.lot', lot.id));
  assert.equal(field(spec3, 'template_id').default, null, 'an unrelated transfer template is not pre-selected');
  assert.equal(defaults(spec3).subject, RECALL_DEFAULTS.en.subject);
  assert.equal(defaults(spec3).body, RECALL_DEFAULTS.en.body);
  assert.equal(field(spec2, 'template_id').default, null, 'no saved template is pre-selected');
  assert.equal(defaults(spec2).subject, RECALL_DEFAULTS.en.subject);
  assert.deepEqual(spec2.onchange({ ...defaults(spec2), template_id: tpl.id, lang: 'en' }, 'template_id', db), { subject: 'Recall {{ object.name }}', body: 'Return {{ object.recalled_lots }}' }, 'picking a saved template loads it');
  assert.equal(field(spec2, 'template_id').domain(read(db, 'mail.template', tpl.id)), true);
  assert.equal(field(spec2, 'template_id').domain(read(db, 'mail.template', other.id)), false);
  assert.equal(field(spec2, 'template_id').domain(read(db, 'mail.template', foreign.id)), false);
  assert.deepEqual(spec2.onchange({ ...defaults(spec2), template_id: tpl.id, lang: 'ar' }, 'lang', db), { subject: 'استدعاء {{ object.name }}', body: 'Return {{ object.recalled_lots }}' });
  assert.deepEqual(spec2.onchange({ ...defaults(spec2), lang: 'ar' }, 'lang', db), RECALL_DEFAULTS.ar, 'with no template, the language switches the built-in text');
  assert.deepEqual(spec2.onchange({ ...defaults(spec2), template_id: null, lang: 'en' }, 'template_id', db), RECALL_DEFAULTS.en);
  assert.deepEqual(spec2.onchange({ ...defaults(spec2), template_id: other.id, lang: 'en' }, 'template_id', db), RECALL_DEFAULTS.en, 'a template of another kind is ignored');
  assert.deepEqual(spec2.onchange(defaults(spec2), 'subject', db), {});
  assert.ok(models['mail.template'].fields.model.options.some(([key]) => key === 'stock.picking'));
});

test('Send builds the recall for the server and sends nothing itself; it refuses an empty or foreign choice and a contact without email', () => {
  let { db, lot, d1, d2, w, product } = deliveredLot();
  const rec = read(db, 'stock.lot', lot.id);
  const spec = lotRecallWizard(db, rec);
  const vals = defaults(spec);
  const messages = db.messages.length;
  const out = runLotRecall(db, rec, { ...vals, picking_ids: [d2, d1] });
  assert.equal(out.db, db, 'the wizard writes nothing');
  assert.equal(out.db.messages.length, messages);
  assert.deepEqual(out.emailPayloads[lot.id], { picking_ids: [d1, d2], subject: vals.subject, body: vals.body, lang: 'en' });

  assert.throws(() => runLotRecall(db, rec, { ...vals, picking_ids: [] }), /Select at least one delivery/);
  const other = create(db, 'stock.picking', { picking_type_id: w.out_type_id, partner_id: 4, state: 'ready', move_ids: [{ product_id: product, qty: 1 }] });
  assert.throws(() => runLotRecall(other.db, rec, { ...vals, picking_ids: [d1, other.id] }), /Only deliveries of this lot\/serial number can be recalled/);
  assert.throws(() => runLotRecall(db, rec, { ...vals, subject: '  ' }), /Enter a subject/);
  assert.throws(() => runLotRecall(db, rec, { ...vals, body: '' }), /Enter the email body/);

  // A contact without email is named, in the wizard and when sending; its company's address is used when it has one.
  db = write(db, 'res.partner', 3, { email: '' });
  const alerts = field(spec, 'alerts').compute(vals, db);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].message, `Sara Hassan (${read(db, 'stock.picking', d2).name}) has no email address.`);
  assert.throws(() => runLotRecall(db, rec, vals), /Sara Hassan .* has no email address/);
  assert.doesNotThrow(() => runLotRecall(db, rec, { ...vals, picking_ids: [d1] }));
  db = write(db, 'res.partner', 3, { parent_id: 4 });
  assert.deepEqual(field(spec, 'alerts').compute(vals, db), []);
  db = write(db, 'res.partner', 3, { parent_id: null, email: 'not an address' });
  assert.match(field(spec, 'alerts').compute(vals, db)[0].message, /has an invalid email address/);
});

test('recall mails for the server: rendered per delivery, to each contact, with the company as reply-to', () => {
  let { db, lot, d1, d2 } = deliveredLot();
  db = write(db, 'res.company', 1, { email: 'quality@mizan.example' });
  const send = { picking_ids: [d1, d2], subject: 'Recall {{ object.name }}', body: 'Dear {{ object.partner_id.name }}: {{ object.recalled_products }} / {{ object.recalled_lots }}' };
  const mails = recallMails(db, lot, send);
  assert.deepEqual(mails.map((m) => [m.picking.id, m.to, m.replyTo]), [[d1, 'sales@nilefurniture.example', 'quality@mizan.example'], [d2, 'sara.h@mail.example', 'quality@mizan.example']]);
  assert.equal(mails[1].subject, `Recall ${read(db, 'stock.picking', d2).name}`);
  assert.equal(mails[1].body, 'Dear Sara Hassan: [BF-1] Baby formula / L-RECALL');
  assert.equal(recallMails(db, lot, { ...send, subject: 'A\r\nBcc: x@y.example' })[0].subject, 'A Bcc: x@y.example', 'a subject stays on one line');
  assert.throws(() => recallMails(db, lot, null), /Select at least one delivery/);
  assert.throws(() => recallMails(db, lot, { ...send, picking_ids: [999] }), /Only deliveries/);
  assert.throws(() => recallMails(db, lot, send, { canSee: (model) => model !== 'stock.picking' }), /Only deliveries/);
  assert.throws(() => recallMails(db, lot, send, { canSee: (model) => model !== 'res.partner' }), /The customer has no email address/);
  assert.equal(recallMails(write(db, 'res.company', 1, { email: '' }), lot, send)[0].replyTo, null);
});

test('recall messages read in Arabic', () => {
  assert.equal(translatePattern('Sara Hassan (WH/OUT/00002) has no email address.', () => undefined), 'لا يوجد عنوان بريد إلكتروني لجهة الاتصال Sara Hassan (WH/OUT/00002).');
  assert.equal(translatePattern('Product recall email sent to a@b.example for lot/serial number L-1', () => undefined), 'أُرسل بريد استدعاء المنتج إلى a@b.example لرقم الدفعة/التسلسل L-1');
  assert.equal(translatePattern('Recall email sent for 1 of 2 deliveries. Not sent: WH/OUT/1', () => undefined), 'أُرسل بريد الاستدعاء لـ 1 من 2 تسليمات. لم يُرسل إلى: WH/OUT/1');
});
