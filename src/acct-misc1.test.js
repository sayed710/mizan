import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { translate } from './i18n.js';
import { postMove, creditNote } from './models/accounting.js';
import { accountId } from './models/ledger.js';
import { journalCards, taxesByTax } from './models/finance.js';
import { applyRule, autoReconcile } from './models/reconcile.js';
import { unreconcile } from './models/bank.js';
import { defaultTaxRepartitionLines } from './models/taxes.js';
import { createCompany } from './models/company.js';

const MODEL = 'account.reconcile.model';
const LINE = 'account.bank.statement.line';
const ACT = 'mail.activity';

// ---- 1. disable_dashboard_graph -------------------------------------------------------------

const saleCard = (db) => journalCards(db, '2026-01-20').find((c) => c.kind === 'sale');

test('journal dashboard graph is skipped when disable_dashboard_graph is on', () => {
  const base = seed();
  const card = saleCard(base);
  assert.equal(models['account.journal'].fields.disable_dashboard_graph.type, 'boolean');
  assert.equal(card.journal.disable_dashboard_graph, false);
  assert.ok(card.monthlyTotals.length > 0, 'graph data is computed by default');
  const off = write(base, 'account.journal', card.journal.id, { disable_dashboard_graph: true });
  const disabled = saleCard(off);
  assert.deepEqual(disabled.monthlyTotals, []);
  // The other journals are unaffected and toggling back restores the graph.
  const other = journalCards(off, '2026-01-20').filter((c) => c.kind === 'purchase');
  assert.ok(other.every((c) => c.monthlyTotals.length > 0));
  assert.ok(saleCard(write(off, 'account.journal', card.journal.id, { disable_dashboard_graph: false })).monthlyTotals.length > 0);
  // Sync keeps the flag.
  const synced = applyDiff(base, diffDb(base, off), { isAdmin: true });
  assert.equal(read(synced, 'account.journal', card.journal.id).disable_dashboard_graph, true);
});

// ---- 2. next activity on reconcile models ---------------------------------------------------

const bankJournal = (db) => search(db, 'account.journal').find((j) => j.type === 'bank' && (j.company_id ?? 1) === 1);
const typeByName = (db, name) => search(db, 'mail.activity.type').find((t) => t.name === name);

function activityRule(db, activityTypeId, vals = {}) {
  const fee = accountId(db, '600000');
  return create(db, MODEL, {
    name: 'Fee with activity',
    next_activity_type_id: activityTypeId,
    line_ids: [{ account_id: fee, label: 'Fee', amount_type: 'percentage', amount_string: '100' }],
    ...vals,
  });
}

test('the standard activity types are seeded and migrated', () => {
  const db = seed();
  assert.ok(typeByName(db, 'To-Do') && typeByName(db, 'Call'));
  const stripped = { ...db, schema_version: 96, records: { ...db.records, 'mail.activity.type': [] }, seq: { ...db.seq, 'mail.activity.type': 0 } };
  const migrated = migrate(stripped);
  assert.equal(migrated.schema_version, SCHEMA_VERSION);
  assert.ok(typeByName(migrated, 'To-Do'));
  assert.equal(search(migrate(migrated, SCHEMA_VERSION), 'mail.activity.type').length, search(migrated, 'mail.activity.type').length);
});

test('reconciling a line with a model schedules its next activity on the resulting move', () => {
  const base = seed();
  const call = typeByName(base, 'Call');
  const withType = write(base, 'mail.activity.type', call.id, { summary: 'Check the fee', delay_count: 2, delay_unit: 'days' });
  const rule = activityRule(withType, call.id);
  const line = create(rule.db, LINE, { journal_id: bankJournal(rule.db).id, date: '2026-10-01', state: 'to_check', payment_ref: 'Fee', amount: -25 });
  const after = applyRule(line.db, read(line.db, MODEL, rule.id), read(line.db, LINE, line.id));
  const updated = read(after, LINE, line.id);
  assert.equal(updated.state, 'reconciled');
  const acts = search(after, ACT).filter((a) => a.res_model === 'account.move' && a.res_id === updated.bank_move_id);
  assert.equal(acts.length, 1);
  assert.equal(acts[0].activity_type_id, call.id);
  assert.equal(acts[0].summary, 'Check the fee');
  assert.equal(acts[0].activity_type, 'call');
  assert.ok(acts[0].date_deadline > new Date().toISOString().slice(0, 10) || acts[0].date_deadline.length === 10);

  // A model without a next activity schedules nothing.
  const plain = activityRule(line.db, null, { name: 'Plain' });
  const line2 = create(plain.db, LINE, { journal_id: bankJournal(plain.db).id, date: '2026-10-01', state: 'to_check', payment_ref: 'Fee 2', amount: -5 });
  const noAct = applyRule(line2.db, read(line2.db, MODEL, plain.id), read(line2.db, LINE, line2.id));
  assert.equal(search(noAct, ACT).filter((a) => a.res_model === 'account.move').length, 0);

  // Undoing the reconciliation keeps the activity, like Odoo.
  const undone = unreconcile(after, read(after, LINE, line.id)).db;
  assert.equal(read(undone, LINE, line.id).state, 'to_check');
  assert.equal(search(undone, ACT).filter((a) => a.res_model === 'account.move' && a.res_id === updated.bank_move_id).length, 1);
});

test('a bank line in foreign currency schedules the activity once reconciled, a partial match does not', () => {
  const base = seed();
  const eur = search(base, 'res.currency').find((c) => c.name === 'EUR');
  const todo = typeByName(base, 'To-Do');
  const rule = activityRule(base, todo.id);
  const line = create(rule.db, LINE, { journal_id: bankJournal(rule.db).id, date: '2026-10-01', state: 'to_check', payment_ref: 'FX fee', amount: -100, foreign_currency_id: eur.id, amount_currency: -92 });
  const after = applyRule(line.db, read(line.db, MODEL, rule.id), read(line.db, LINE, line.id));
  const updated = read(after, LINE, line.id);
  assert.equal(updated.state, 'reconciled');
  assert.equal(search(after, ACT).filter((a) => a.res_id === updated.bank_move_id && a.activity_type_id === todo.id).length, 1);

  // Partial: the model covers only 40% of the line, so it is not reconciled and no activity is scheduled.
  const partial = create(base, MODEL, { name: 'Partial', next_activity_type_id: todo.id, line_ids: [{ account_id: accountId(base, '600000'), label: 'Part', amount_type: 'percentage', amount_string: '40' }] });
  const pline = create(partial.db, LINE, { journal_id: bankJournal(partial.db).id, date: '2026-10-01', state: 'to_check', payment_ref: 'Part', amount: -100 });
  const pafter = applyRule(pline.db, read(pline.db, MODEL, partial.id), read(pline.db, LINE, pline.id));
  assert.equal(read(pafter, LINE, pline.id).state, 'to_check');
  assert.equal(search(pafter, ACT).length, search(pline.db, ACT).length);
});

test('the next activity type must exist and be usable on journal entries, also through sync', () => {
  const base = seed();
  const todo = typeByName(base, 'To-Do');
  assert.throws(() => activityRule(base, 9999), /activity type/i);
  const other = create(base, 'mail.activity.type', { name: 'Partners only', res_model: 'res.partner' });
  assert.throws(() => activityRule(other.db, other.id), /cannot be used on journal entries/);
  const ok = activityRule(other.db, todo.id);
  const bad = { ...ok.db, records: { ...ok.db.records, [MODEL]: ok.db.records[MODEL].map((m) => (m.id === ok.id ? { ...m, next_activity_type_id: other.id } : m)) } };
  assert.throws(() => applyDiff(ok.db, diffDb(ok.db, bad), { isAdmin: true }), /cannot be used on journal entries/);
  const fine = { ...ok.db, records: { ...ok.db.records, [MODEL]: ok.db.records[MODEL].map((m) => (m.id === ok.id ? { ...m, name: 'Renamed' } : m)) } };
  assert.equal(read(applyDiff(ok.db, diffDb(ok.db, fine), { isAdmin: true }), MODEL, ok.id).name, 'Renamed');
});

test('auto-reconciliation skips an archived next activity type', () => {
  const base = seed();
  const todo = typeByName(base, 'To-Do');
  const rule = activityRule(base, todo.id, { trigger: 'auto_reconcile' });
  const archived = write(rule.db, 'mail.activity.type', todo.id, { active: false });
  const line = create(archived, LINE, { journal_id: bankJournal(archived).id, date: '2026-10-01', state: 'to_check', payment_ref: 'Archived activity', amount: -25 });
  const after = autoReconcile(line.db, { lineIds: [line.id] });
  assert.equal(read(after, LINE, line.id).state, 'reconciled');
  assert.ok(read(after, LINE, line.id).allocations.some((allocation) => allocation.reconcile_model_id === rule.id));
  assert.equal(search(after, ACT).length, search(line.db, ACT).length);
});

test('activity types are shared by all companies', () => {
  const base = seed();
  const co2 = create(base, 'res.company', { name: 'Company 2', currency_id: 1 });
  assert.ok(typeByName(co2.db, 'To-Do'));
  assert.equal(typeByName(co2.db, 'To-Do').company_id ?? null, null);
});

// ---- 3. group_tax_id ------------------------------------------------------------------------

function groupTaxDb(use = 'sale') {
  let db = seed();
  const vat = accountId(db, use === 'sale' ? '251000' : '251000');
  const mk = (vals) => { const r = create(db, 'account.tax', { type_tax_use: use, ...vals }); db = r.db; return r.id; };
  const c1 = mk({ name: 'Child 6%', amount_type: 'percent', amount: 6, ...defaultTaxRepartitionLines(vat, []) });
  const c2 = mk({ name: 'Child 4%', amount_type: 'percent', amount: 4, ...defaultTaxRepartitionLines(vat, []) });
  const group = mk({ name: 'Group 10%', amount_type: 'group', children_tax_ids: [c1, c2] });
  const plain = mk({ name: 'Plain 5%', amount_type: 'percent', amount: 5, ...defaultTaxRepartitionLines(vat, []) });
  return { db, c1, c2, group, plain };
}

const taxLines = (m) => (m.line_ids ?? []).filter((l) => l.tax_name && !l.tax_zero && l.tax_id != null && !l.tax_grid_base);

for (const [label, type, use] of [['invoice', 'out_invoice', 'sale'], ['vendor bill', 'in_invoice', 'purchase']]) {
  test(`group tax children carry the originator group on a ${label}, a refund and a credit note`, () => {
    const { db, c1, c2, group, plain } = groupTaxDb(use);
    const line = models['account.move'].fields.invoice_line_ids.onchange({ product_id: 1, qty: 1, price_unit: 100, discount: 0, tax_ids: [group, plain] }, 'tax_ids', db, { move_type: type, company_id: 1 });
    const doc = create(db, 'account.move', { move_type: type, partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
    const posted = postMove(doc.db, doc.id);
    const lines = taxLines(read(posted, 'account.move', doc.id));
    const byTax = (id) => lines.find((l) => l.tax_id === id);
    assert.equal(byTax(c1).group_tax_id, group);
    assert.equal(byTax(c2).group_tax_id, group);
    assert.equal(byTax(plain).group_tax_id ?? null, null);

    // The tax report shows the group as one row, with its children reported under it.
    const rows = taxesByTax(posted, {}).filter((r) => r.side === use);
    const groupRow = rows.find((r) => r.tax_id === group);
    assert.ok(groupRow, 'group row exists');
    assert.equal(groupRow.name, 'Group 10%');
    assert.equal(groupRow.tax, 10);
    assert.ok(!rows.some((r) => r.tax_id === c1 || r.tax_id === c2));
    assert.ok(rows.some((r) => r.tax_id === plain));

    // The refund / credit note keeps the originator group.
    const refund = creditNote(posted, read(posted, 'account.move', doc.id));
    const refundPosted = postMove(refund.db, refund.id);
    const refundLines = taxLines(read(refundPosted, 'account.move', refund.id));
    assert.ok(refundLines.length >= 3);
    assert.equal(refundLines.find((l) => l.tax_id === c1).group_tax_id, group);

    // Guard: a client cannot attach an arbitrary group tax to a tax line, also through sync (draft entry, so edits are allowed).
    const edit = (state, fn) => ({ ...state, records: { ...state.records, 'account.move': state.records['account.move'].map((x) => (x.id === doc.id ? fn(x) : x)) } });
    const draft = edit(posted, (x) => ({ ...x, state: 'draft', posting_order: null }));
    const forged = edit(draft, (x) => ({ ...x, line_ids: x.line_ids.map((l) => (l.tax_id === plain ? { ...l, group_tax_id: group } : l)) }));
    assert.throws(() => applyDiff(draft, diffDb(draft, forged), { isAdmin: true }), /Originator group of taxes/);
    const forgedSnapshot = edit(forged, (x) => ({ ...x, invoice_line_ids: x.invoice_line_ids.map((l) => ({ ...l, tax_breakdown: [...(l.tax_breakdown ?? []), { tax_id: plain, group_tax_id: group }] })) }));
    assert.throws(() => applyDiff(draft, diffDb(draft, forgedSnapshot), { isAdmin: true }), /Originator group of taxes/);
    const untouched = edit(draft, (x) => ({ ...x, narration: 'note' }));
    assert.doesNotThrow(() => applyDiff(draft, diffDb(draft, untouched), { isAdmin: true }));
  });
}

test('group_tax_id is a readonly Journal Items column and the labels are translated', () => {
  assert.equal(models['account.move'].fields.line_ids.fields.group_tax_id.readonly, true);
  for (const text of ['Originator Group of Taxes', 'Disable chart to speed up dashboard', 'Next Activity', 'Enable Chart', 'Disable Chart']) {
    assert.notEqual(translate(text, 'ar'), text, text);
  }
});

test('sync rejects swapped originator groups while accepting the generated invoice and refund', () => {
  let { db, c1, c2, group } = groupTaxDb();
  const other = create(db, 'account.tax', { name: 'Second group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [c2] });
  db = other.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange({ product_id: 1, qty: 1, price_unit: 100, discount: 0, tax_ids: [group, other.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const refund = creditNote(posted, read(posted, 'account.move', doc.id));
  const completed = postMove(refund.db, refund.id);
  const base = { ...completed, records: { ...completed.records, 'account.move': completed.records['account.move'].map((m) => [doc.id, refund.id].includes(m.id) ? { ...m, state: 'draft', posting_order: null } : m) } };
  const edit = (id, fn) => ({ ...base, records: { ...base.records, 'account.move': base.records['account.move'].map((m) => m.id === id ? fn(m) : m) } });
  for (const id of [doc.id, refund.id]) {
    const legitimate = edit(id, (m) => ({ ...m, narration: 'verified' }));
    assert.doesNotThrow(() => applyDiff(base, diffDb(base, legitimate), { isAdmin: true }));
    const swapped = edit(id, (m) => ({ ...m, line_ids: m.line_ids.map((l) => l.tax_id === c1 ? { ...l, group_tax_id: other.id } : l.tax_id === c2 && l.group_tax_id === other.id ? { ...l, group_tax_id: group } : l) }));
    assert.throws(() => applyDiff(base, diffDb(base, swapped), { isAdmin: true }), /Originator group of taxes/);
  }
});

test('sync rejects swapping groups on two lines for the same child tax', () => {
  let { db, c1, group } = groupTaxDb();
  const other = create(db, 'account.tax', { name: 'Second group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [c1] });
  db = other.db;
  const makeLine = (tax, price) => models['account.move'].fields.invoice_line_ids.onchange({ product_id: 1, qty: 1, price_unit: price, discount: 0, tax_ids: [tax] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(group, 100), makeLine(other.id, 200)] });
  const posted = postMove(doc.db, doc.id);
  const draft = { ...posted, records: { ...posted.records, 'account.move': posted.records['account.move'].map((m) => m.id === doc.id ? { ...m, state: 'draft', posting_order: null } : m) } };
  const forged = { ...draft, records: { ...draft.records, 'account.move': draft.records['account.move'].map((m) => m.id === doc.id ? { ...m, line_ids: m.line_ids.map((l) => l.tax_id === c1 ? { ...l, group_tax_id: l.group_tax_id === group ? other.id : group } : l) } : m) } };
  const reordered = { ...draft, records: { ...draft.records, 'account.move': draft.records['account.move'].map((m) => m.id === doc.id ? { ...m, line_ids: [...m.line_ids].reverse() } : m) } };
  assert.doesNotThrow(() => applyDiff(draft, diffDb(draft, reordered), { isAdmin: true }));
  assert.throws(() => applyDiff(draft, diffDb(draft, forged), { isAdmin: true }), /Originator group of taxes/);
  assert.throws(() => applyDiff(draft, diffDb(draft, forged), { isAdmin: true, internal: true }), /Originator group of taxes/);
  const forgedSnapshots = { ...forged, records: { ...forged.records, 'account.move': forged.records['account.move'].map((m) => m.id === doc.id ? { ...m, invoice_line_ids: m.invoice_line_ids.map((l) => ({ ...l, tax_breakdown: l.tax_breakdown.map((t) => t.tax_id === c1 ? { ...t, group_tax_id: t.group_tax_id === group ? other.id : group } : t) })) } : m) } };
  assert.throws(() => applyDiff(draft, diffDb(draft, forgedSnapshots), { isAdmin: true }), /Originator group of taxes/);
  const historic = { ...posted, records: { ...posted.records, 'account.tax': posted.records['account.tax'].map((t) => t.id === group ? { ...t, children_tax_ids: [] } : t) } };
  const note = { ...historic, records: { ...historic.records, 'account.move': historic.records['account.move'].map((m) => m.id === doc.id ? { ...m, narration: 'historic' } : m) } };
  assert.doesNotThrow(() => applyDiff(historic, diffDb(historic, note), { isAdmin: true }));
});

test('company 2 group taxes sync and cannot be replaced by a company 1 group', () => {
  const first = groupTaxDb();
  const company = createCompany(first.db, { name: 'Second Company' });
  let db = company.db;
  const settings = read(db, 'res.company', company.id);
  const group = create(db, 'account.tax', { name: 'Company 2 group', company_id: company.id, type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [settings.account_sale_tax_id] });
  db = group.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: company.id });
  const doc = create(db, 'account.move', { company_id: company.id, move_type: 'out_invoice', partner_id: 3, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const draft = { ...posted, records: { ...posted.records, 'account.move': posted.records['account.move'].map((m) => m.id === doc.id ? { ...m, state: 'draft', posting_order: null } : m) } };
  const change = (fn) => ({ ...draft, records: { ...draft.records, 'account.move': draft.records['account.move'].map((m) => m.id === doc.id ? fn(m) : m) } });
  const legitimate = change((m) => ({ ...m, narration: 'company 2' }));
  assert.doesNotThrow(() => applyDiff(draft, diffDb(draft, legitimate), { isAdmin: true }));
  const forged = change((m) => ({ ...m, line_ids: m.line_ids.map((l) => l.group_tax_id === group.id ? { ...l, group_tax_id: first.group } : l) }));
  assert.throws(() => applyDiff(draft, diffDb(draft, forged), { isAdmin: true }), /Originator group of taxes/);
});
