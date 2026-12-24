import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, unlink } from './orm.js';
import { duplicateValues } from './duplicate.js';
import { models, modelsForApps, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { cancelOrder } from './models/sales.js';
import { seed } from './seed.js';
import { applyDiff, diffDb } from './sync.js';

// A user with only the Sales app, with the write options server/index.js gives such a user.
const clerk = { author: 'clerk', isAdmin: false, apps: ['sales'], allowed: writableModelsForApps(['sales']), readOnly: readOnlyForApps(['sales']), readable: modelsForApps(['sales']) };
const sync = (db, next, options = clerk) => applyDiff(db, diffDb(db, next), options);
/** A change written straight into the records, as a modified client sends it. */
const forge = (db, model, id, patch) => ({ ...db, records: { ...db.records, [model]: db.records[model].map((r) => (r.id === id ? { ...r, ...(typeof patch === 'function' ? patch(r) : patch) } : r)) } });
const press = (db, id, label, values) => models['sale.order'].form.buttons.find((b) => b.label === label).run(db, read(db, 'sale.order', id), values).db;
const order = (db) => create(db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 2, price_unit: 100, tax: 0 }] });
const confirmedOrder = (db = seed()) => {
  const made = order(db);
  return { db: press(made.db, made.id, 'Confirm'), id: made.id };
};

test('W5: a client cannot reopen, confirm or cancel an order by writing its state', () => {
  const sold = confirmedOrder();
  for (const state of ['draft', 'sent']) {
    assert.throws(() => sync(sold.db, forge(sold.db, 'sale.order', sold.id, { state })), /status change is not allowed/);
  }
  const quoted = order(seed());
  assert.throws(() => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { state: 'sale' })), /no delivery/);
  // One delivery for part of the goods is not a confirmation either.
  const short = create(quoted.db, 'stock.picking', { picking_type: 'outgoing', sale_id: quoted.id, state: 'ready', move_ids: [{ product_id: 7, qty: 1 }] });
  assert.throws(() => applyDiff(quoted.db, diffDb(quoted.db, forge(short.db, 'sale.order', quoted.id, { state: 'sale' })), { author: 'boss', isAdmin: true }), /no delivery/);
  // A quotation may be sent, returned to draft and cancelled, and a confirmation with its delivery syncs.
  const sent = sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { state: 'sent' }));
  assert.equal(read(sync(sent, forge(sent, 'sale.order', quoted.id, { state: 'draft' })), 'sale.order', quoted.id).state, 'draft');
  const saved = applyDiff(quoted.db, diffDb(quoted.db, press(quoted.db, quoted.id, 'Confirm')), { author: 'boss', isAdmin: true });
  assert.equal(read(saved, 'sale.order', quoted.id).state, 'sale');
  assert.equal(search(saved, 'stock.picking').filter((p) => p.sale_id === quoted.id).length, 1);
});

test('W11: only draft or cancelled orders are deleted', () => {
  const sold = confirmedOrder();
  assert.throws(() => unlink(sold.db, 'sale.order', [sold.id]), /first cancel it/);
  const gone = { ...sold.db, records: { ...sold.db.records, 'sale.order': sold.db.records['sale.order'].filter((o) => o.id !== sold.id), 'stock.picking': sold.db.records['stock.picking'].filter((p) => p.sale_id !== sold.id) } };
  assert.throws(() => sync(sold.db, gone, { author: 'boss', isAdmin: true }), /first cancel it/);
  const quoted = order(seed());
  assert.ok(!read(sync(quoted.db, unlink(quoted.db, 'sale.order', [quoted.id])), 'sale.order', quoted.id));
});

const taxedQuote = () => {
  const made = create(seed(), 'account.tax', { name: 'VAT 14 test', amount: 14, amount_type: 'percent', type_tax_use: 'sale' });
  const line = models['sale.order'].fields.order_line.onchange({ product_id: 7, qty: 2, price_unit: 100, tax_ids: [made.id] }, 'tax_ids', made.db, { company_id: 1 });
  return { ...create(made.db, 'sale.order', { partner_id: 3, order_line: [line] }), taxId: made.id };
};
const lines = (patch) => (o) => ({ order_line: o.order_line.map((l) => ({ ...l, ...patch })) });
const noTax = { tax: 0, tax_id: null, tax_name: '', tax_breakdown: null, invoice_repartition_line_ids: [], refund_repartition_line_ids: [] };

test('W4: hidden money fields of a confirmed order cannot be changed by a client', () => {
  const quoted = taxedQuote();
  const db = press(quoted.db, quoted.id, 'Confirm');
  const tamper = (patch) => () => sync(db, forge(db, 'sale.order', quoted.id, patch));
  assert.throws(tamper(lines(noTax)), /cannot change/);
  for (const patch of [{ currency_id: 2 }, { fiscal_position_id: 1 }, { loyalty_uses: [{ programId: 1, spent: 5 }] }, { amount_paid: 500 }, { payment_state: 'paid' }]) {
    assert.throws(tamper(patch), /cannot change|does not match the codes/, JSON.stringify(patch));
  }
  assert.throws(tamper(lines({ qty_invoiced: 2 })), /follows its invoices/);
  // The invoicing fields an administrator's Create Invoice writes are not a forgery.
  const billed = press(db, quoted.id, 'Create Invoice', { method: 'regular' });
  const saved = sync(db, billed, { author: 'boss', isAdmin: false });
  assert.equal(read(saved, 'sale.order', quoted.id).order_line[0].qty_invoiced, 2);
  assert.throws(() => sync(saved, forge(saved, 'sale.order', quoted.id, lines({ qty_invoiced: 0 }))), /follows its invoices/);
  // Another hidden key would cut the line from its invoice.
  assert.throws(() => sync(saved, forge(saved, 'sale.order', quoted.id, lines({ qty_invoiced: 0, sale_line_key: 'other' }))), /cannot change/);
});

test('W4: a cancel changes only what confirming recorded on the codes, and gives cards and programs theirs back', () => {
  const program = create(seed(), 'loyalty.program', { name: 'Gifts', program_type: 'gift_card' });
  const card = create(program.db, 'loyalty.card', { program_id: program.id, code: 'GIFT50', points: 50 });
  const made = create(card.db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 2, price_unit: 100, tax: 0 }],
    loyalty_uses: [{ programId: program.id, cardCode: 'GIFT50', spent: 50, gift: true }] });
  const db = press(made.db, made.id, 'Confirm');
  assert.deepEqual([read(db, 'loyalty.card', card.id).points, read(db, 'loyalty.card', card.id).state], [0, 'used']);
  const cancelled = cancelOrder(db, 'sale.order', read(db, 'sale.order', made.id));
  const salesperson = { author: 'boss', isAdmin: false };
  const send = (next, from = db) => () => sync(from, next, salesperson);
  assert.equal(read(send(cancelled)(), 'loyalty.card', card.id).points, 50);
  const [use] = read(cancelled, 'sale.order', made.id).loyalty_uses;
  for (const loyalty_uses of [[], [use, { programId: 3, earn: true }], [{ ...use, spent: 1 }]]) {
    assert.throws(send(forge(cancelled, 'sale.order', made.id, { loyalty_uses })), /cannot change|does not match the codes/);
  }
  // The order alone, or a card given back only in part or still used, would lose the customer's balance.
  for (const patch of [{ points: 0, state: 'used' }, { points: 20 }, { state: 'used' }]) {
    assert.throws(send(forge(cancelled, 'loyalty.card', card.id, patch)), /cannot change/, JSON.stringify(patch));
  }
  // A bill paid with the card in the same change took it again.
  const bill = create(forge(cancelled, 'loyalty.card', card.id, { points: 20 }), 'pos.order', { state: 'paid', lines: [], loyalty_uses: [{ programId: program.id, cardCode: 'GIFT50', spent: 30, gift: true }] });
  assert.doesNotThrow(send(bill.db));

  const counted = forge(db, 'loyalty.program', program.id, { usage_count: 3 });
  const limited = forge(counted, 'sale.order', made.id, (o) => ({ loyalty_uses: o.loyalty_uses.map((u) => ({ ...u, consumed_usage: 1 })) }));
  const back = cancelOrder(limited, 'sale.order', read(limited, 'sale.order', made.id));
  assert.equal(read(send(back, limited)(), 'loyalty.program', program.id).usage_count, 2);
  assert.throws(send(forge(back, 'loyalty.program', program.id, { usage_count: 3 }), limited), /cannot change/);
});

test('W4: a quotation tax snapshot must be the one of its taxes', () => {
  const quoted = taxedQuote();
  for (const patch of [noTax, { tax: 0 }, { tax_breakdown: null, tax: 1, tax_name: 'x' }, { tax_ids: [], tax_id: null, tax: 14, tax_include: true }]) {
    assert.throws(() => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, lines(patch))), /do not match/, JSON.stringify(patch));
  }
  // Removing the taxes, choosing them again and editing other fields all sync.
  const bare = sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, lines({ tax_ids: [], tax_id: null, ...noTax, tax_breakdown: [] })));
  assert.equal(read(bare, 'sale.order', quoted.id).amount_tax ?? 0, 0);
  const picked = models['sale.order'].fields.order_line.onchange({ ...read(bare, 'sale.order', quoted.id).order_line[0], tax_ids: [quoted.taxId] }, 'tax_ids', bare, { company_id: 1 });
  assert.ok(sync(bare, forge(bare, 'sale.order', quoted.id, { order_line: [picked] })));
  const product = models['sale.order'].fields.order_line.onchange({ product_id: 1, qty: 1 }, 'product_id', quoted.db, { company_id: 1 });
  assert.ok(sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, (o) => ({ order_line: [...o.order_line, product] }))));
});

test("W12: an order links only its own company's records, or shared ones", () => {
  let db = seed();
  const own = (model, vals) => {
    const made = create(db, model, vals);
    db = made.db;
    return made.id;
  };
  const other = own('res.company', { name: 'Other Co', currency_id: read(db, 'res.company', 1).currency_id });
  const foreign = {
    warehouse_id: own('stock.warehouse', { name: 'Other WH', code: 'OTH' }),
    payment_term_id: own('account.payment.term', { name: 'Other term' }),
    fiscal_position_id: own('account.fiscal.position', { name: 'Other position' }),
    carrier_id: own('delivery.carrier', { name: 'Other carrier' }),
    pricelist_id: own('product.pricelist', { name: 'Other list' }),
  };
  const taxId = own('account.tax', { name: 'Other tax', amount: 5, amount_type: 'percent', type_tax_use: 'sale' });
  for (const [key, model] of [['warehouse_id', 'stock.warehouse'], ['payment_term_id', 'account.payment.term'], ['fiscal_position_id', 'account.fiscal.position'], ['carrier_id', 'delivery.carrier'], ['pricelist_id', 'product.pricelist']]) {
    db = forge(db, model, foreign[key], { company_id: other });
  }
  db = forge(db, 'account.tax', taxId, { company_id: other });
  const quoted = order(db);
  for (const [key, id] of Object.entries(foreign)) {
    assert.throws(() => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { [key]: id })), /belonging to this company/, key);
  }
  const line = models['sale.order'].fields.order_line.onchange({ product_id: 7, qty: 2, price_unit: 100, tax_ids: [taxId] }, 'tax_ids', quoted.db, { company_id: other });
  assert.throws(() => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, { order_line: [line] })), /Taxes: select a record/);
  // Shared records pass.
  const shared = forge(quoted.db, 'account.payment.term', foreign.payment_term_id, { company_id: null });
  assert.ok(sync(shared, forge(shared, 'sale.order', quoted.id, { payment_term_id: foreign.payment_term_id })));
});

test('M4: a cancelled order set back to quotation keeps what it delivered and ships only the rest', () => {
  const sold = confirmedOrder();
  const first = search(sold.db, 'stock.picking').find((p) => p.sale_id === sold.id);
  // Deliver one of the two units, leaving the rest as a backorder, then cancel the order.
  const part = forge(sold.db, 'stock.picking', first.id, { move_ids: first.move_ids.map((m) => ({ ...m, quantity: 1, picked: true })) });
  const validate = models['stock.picking'].form.buttons.find((b) => b.label === 'Validate');
  const done = validate.run(part, read(part, 'stock.picking', first.id), { backorder: true }).db;
  assert.equal(read(done, 'sale.order', sold.id).order_line[0].qty_delivered, 1);
  const cancelled = press(done, sold.id, 'Cancel');
  const signed = forge(cancelled, 'sale.order', sold.id, { signature: 'Ahmed', signed_by: 'Ahmed', signed_on: '2026-01-01' });
  // The signature goes with the step back, and is not edited on the cancelled order.
  assert.throws(() => sync(signed, forge(signed, 'sale.order', sold.id, { state: 'draft' })), /signature/);
  assert.throws(() => sync(signed, forge(signed, 'sale.order', sold.id, { signature: 'Other' })), /signature/);
  const redraft = sync(signed, press(signed, sold.id, 'Set to Quotation'));
  const quote = read(redraft, 'sale.order', sold.id);
  assert.deepEqual([quote.state, quote.signature, quote.order_line[0].qty_delivered], ['draft', '', 1]);
  const more = sync(redraft, forge(redraft, 'sale.order', sold.id, lines({ qty: 3 })));
  const again = press(more, sold.id, 'Confirm');
  const open = search(again, 'stock.picking').filter((p) => p.sale_id === sold.id && !['done', 'cancel'].includes(p.state));
  assert.deepEqual(open.map((p) => p.move_ids.map((m) => [m.product_id, m.qty])), [[[7, 2]]]);
  assert.equal(read(again, 'sale.order', sold.id).order_line[0].qty, 3);
  assert.equal(read(applyDiff(more, diffDb(more, again), { author: 'boss', isAdmin: true }), 'sale.order', sold.id).state, 'sale');
});

test('W1: cancelling closes what is open, keeps what is done, and a written state cannot skip it', () => {
  const sold = confirmedOrder();
  const admin = { author: 'boss', isAdmin: true };
  assert.throws(() => sync(sold.db, forge(sold.db, 'sale.order', sold.id, { state: 'cancel' }), admin), /open deliveries or draft invoices/);
  const billed = press(sold.db, sold.id, 'Create Invoice', { method: 'regular' });
  const half = forge(billed, 'stock.picking', search(billed, 'stock.picking').find((p) => p.sale_id === sold.id).id, { state: 'cancel' });
  assert.throws(() => sync(billed, forge(half, 'sale.order', sold.id, { state: 'cancel' }), admin), /open deliveries or draft invoices/);
  const saved = sync(billed, press(billed, sold.id, 'Cancel'), admin);
  assert.equal(read(saved, 'sale.order', sold.id).state, 'cancel');
  assert.deepEqual(search(saved, 'account.move').filter((m) => m.sale_id === sold.id).map((m) => m.state), ['cancel']);
});

test('a confirmation counts what was really delivered and only transfers that ship to the customer', () => {
  const quoted = order(seed());
  const forged = forge(quoted.db, 'sale.order', quoted.id, (o) => ({ state: 'sale', order_line: o.order_line.map((l) => ({ ...l, qty_delivered: 2 })) }));
  assert.throws(() => sync(quoted.db, forged), /no delivery|do not match its validated transfers/);
  for (const picking_type of ['incoming', 'internal']) {
    const other = create(quoted.db, 'stock.picking', { picking_type, sale_id: quoted.id, state: 'ready', move_ids: [{ product_id: 7, qty: 2 }] });
    assert.throws(() => sync(quoted.db, forge(other.db, 'sale.order', quoted.id, { state: 'sale' }), { author: 'boss', isAdmin: true }), /no delivery/, picking_type);
  }
});

test('an edited invoice does not excuse another invoiced quantity', () => {
  const quoted = taxedQuote();
  const billed = press(press(quoted.db, quoted.id, 'Confirm'), quoted.id, 'Create Invoice', { method: 'regular' });
  const move = search(billed, 'account.move').find((m) => m.sale_id === quoted.id);
  const edited = forge(forge(billed, 'account.move', move.id, { ref: 'PO 12' }), 'sale.order', quoted.id, lines({ qty_invoiced: 0 }));
  assert.throws(() => sync(billed, edited, { author: 'boss', isAdmin: false }), /follows its invoices/);
});

test('a line without a tax record takes only the rate of its product, or of what it discounts', () => {
  const plain = create(seed(), 'product', { name: 'Old rate', type: 'service', tax_id: null, taxes_id: [], sale_tax: 10 });
  const quoted = create(plain.db, 'sale.order', { partner_id: 3, order_line: [{ product_id: 7, qty: 1, price_unit: 100, tax: 0 }] });
  const plus = (line) => () => sync(quoted.db, forge(quoted.db, 'sale.order', quoted.id, (o) => ({ order_line: [...o.order_line, ...[].concat(line)] })));
  const service = { product_id: plain.id, qty: 1, price_unit: 50, tax: 10 };
  assert.ok(plus(service)());
  assert.ok(plus([service, { product_id: 7, qty: 1, price_unit: -5, tax: 10 }])());
  assert.throws(plus({ ...service, tax: 3 }), /do not match/);
  assert.throws(plus({ product_id: 7, qty: 1, price_unit: -5, tax: 10 }), /do not match/);
});

test("another company's tax stays only on the line that had it", () => {
  const other = create(seed(), 'res.company', { name: 'Other Co' });
  const tax = create(other.db, 'account.tax', { name: 'Other tax', amount: 5, amount_type: 'percent', type_tax_use: 'sale' });
  const line = models['sale.order'].fields.order_line.onchange({ product_id: 7, qty: 1, price_unit: 100, tax_ids: [tax.id] }, 'tax_ids', tax.db, { company_id: 1 });
  const quoted = create(tax.db, 'sale.order', { partner_id: 3, order_line: [line] });
  const db = forge(quoted.db, 'account.tax', tax.id, { company_id: other.id });
  assert.ok(sync(db, forge(db, 'sale.order', quoted.id, lines({ qty: 2 }))));
  assert.throws(() => sync(db, forge(db, 'sale.order', quoted.id, (o) => ({ order_line: [...o.order_line, { ...line, product_id: 1, sale_line_key: 'new' }] }))), /Taxes: select a record/);
});

test('a copied quotation keeps its taxes and syncs for a salesperson', () => {
  const db = seed();
  const lines = models['sale.order'].fields.order_line;
  const priced = lines.onchange({ ...lines.newLine({}, db), product_id: 1, qty: 2 }, 'product_id', db, { partner_id: 3 });
  const made = create(db, 'sale.order', { partner_id: 3, order_line: [priced, { product_id: 7, qty: 2, price_unit: 100, tax: 14 }] });
  const original = read(made.db, 'sale.order', made.id);
  assert.ok(original.amount_tax > 0);
  const copy = create(made.db, 'sale.order', duplicateValues('sale.order', original, made.db));
  const saved = read(sync(made.db, copy.db), 'sale.order', copy.id);
  assert.equal(saved.amount_total, original.amount_total);
});
