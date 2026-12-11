import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { seed } from './seed.js';
import { models, modelsForApps, readOnlyForApps, writableModelsForApps } from './models/index.js';
import { applyDiff, diffDb } from './sync.js';
import { migrate, SCHEMA_VERSION } from './migrations.js';
import { translate } from './i18n.js';
import { postMove, creditNote, payMove, payWithDiscount, resetMove, settleWriteoff } from './models/accounting.js';
import { accountId } from './models/ledger.js';
import { journalCards, taxesByTax } from './models/finance.js';
import { applyRule, autoReconcile } from './models/reconcile.js';
import { unreconcile } from './models/bank.js';
import { defaultTaxRepartitionLines } from './models/taxes.js';
import { createCompany } from './models/company.js';
import { reversePayment, reverseWriteoff } from './models/pay.js';
import { addDays, today } from './models/common.js';
import { journalAudit } from './models/journal_audit.js';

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

test('reconciliation activity deadlines use the configured base date', () => {
  for (const [delayFrom, prior, expected] of [
    ['previous_activity', true, '2035-01-12'],
    ['current_date', true, addDays(today(), 2)],
    ['previous_activity', false, addDays(today(), 2)],
  ]) {
    const base = seed();
    const todo = typeByName(base, 'To-Do');
    const configured = write(base, 'mail.activity.type', todo.id, { delay_count: 2, delay_unit: 'days', delay_from: delayFrom });
    const rule = activityRule(configured, todo.id);
    const line = create(rule.db, LINE, { journal_id: bankJournal(rule.db).id, date: '2026-10-01', state: 'to_check', payment_ref: 'Deadline', amount: -25 });
    const moveId = read(line.db, LINE, line.id).bank_move_id;
    let withPrior = prior ? create(line.db, ACT, { res_model: 'account.move', res_id: moveId, date_deadline: '2035-01-10', summary: 'Prior' }).db : line.db;
    if (prior) withPrior = create(withPrior, ACT, { res_model: 'account.move', res_id: moveId, date_deadline: '2040-01-01', summary: 'Done', done: true }).db;
    const after = applyRule(withPrior, read(withPrior, MODEL, rule.id), read(withPrior, LINE, line.id));
    const scheduled = search(after, ACT).find((activity) => activity.res_id === moveId && activity.activity_type_id === todo.id);
    assert.equal(scheduled.date_deadline, expected);
  }
});

test('activity types are shared by all companies', () => {
  const base = seed();
  const co2 = create(base, 'res.company', { name: 'Company 2', currency_id: 1 });
  assert.ok(typeByName(co2.db, 'To-Do'));
  assert.equal(typeByName(co2.db, 'To-Do').company_id ?? null, null);
});

test('activity types are readable but require Settings access to change through sync', () => {
  const db = seed();
  const todo = typeByName(db, 'To-Do');
  const apps = ['accounting'];
  assert.ok(modelsForApps(apps).has('mail.activity.type'));
  assert.ok(readOnlyForApps(apps)?.has('mail.activity.type'));
  assert.equal(writableModelsForApps(apps).has('mail.activity.type'), false);
  assert.ok(writableModelsForApps(['settings']).has('mail.activity.type'));
  const changed = write(db, 'mail.activity.type', todo.id, { active: false, delay_count: 10 });
  assert.throws(() => applyDiff(db, diffDb(db, changed), { isAdmin: false, allowed: writableModelsForApps(apps), readOnly: readOnlyForApps(apps) }), /access|read.only/i);
  const created = create(db, 'mail.activity.type', { name: 'Unauthorized type' });
  assert.throws(() => applyDiff(db, diffDb(db, created.db), { isAdmin: false, allowed: writableModelsForApps(apps), readOnly: readOnlyForApps(apps) }), /access|read.only/i);
  const removed = { ...db, records: { ...db.records, 'mail.activity.type': db.records['mail.activity.type'].filter((type) => type.id !== todo.id) } };
  assert.throws(() => applyDiff(db, diffDb(db, removed), { isAdmin: false, allowed: writableModelsForApps(apps), readOnly: readOnlyForApps(apps) }), /access|read.only/i);
  assert.equal(read(applyDiff(db, diffDb(db, changed), { isAdmin: false, allowed: writableModelsForApps(['settings']), readOnly: readOnlyForApps(['settings']) }), 'mail.activity.type', todo.id).active, false);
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
    assert.equal(groupRow.base, 100);
    const auditRow = journalAudit(posted, { from: '2026-03-01', to: '2026-03-01', companyId: 1 }).flatMap((section) => section.taxes).find((tax) => tax.tax_id === group);
    assert.equal(auditRow?.base, 100);
    assert.ok(!rows.some((r) => r.tax_id === c1 || r.tax_id === c2));
    assert.ok(rows.some((r) => r.tax_id === plain));

    // The refund / credit note keeps the originator group.
    const refund = creditNote(posted, read(posted, 'account.move', doc.id));
    const refundPosted = postMove(refund.db, refund.id);
    const refundLines = taxLines(read(refundPosted, 'account.move', refund.id));
    assert.ok(refundLines.length >= 3);
    assert.equal(refundLines.find((l) => l.tax_id === c1).group_tax_id, group);
    assert.equal(taxesByTax(refundPosted, {}).find((r) => r.tax_id === group)?.base, 0);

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

test('manual group tax selection is not remapped by the fiscal position', () => {
  const { db, c1, group, plain } = groupTaxDb();
  const fp = create(db, 'account.fiscal.position', { name: 'Map child' });
  const mapped = write(fp.db, 'account.tax', plain, { fiscal_position_ids: [fp.id], original_tax_ids: [c1] });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group] }, 'tax_ids', mapped, { move_type: 'out_invoice', company_id: 1, fiscal_position_id: fp.id });
  const doc = create(mapped, 'account.move', { move_type: 'out_invoice', partner_id: 5, fiscal_position_id: fp.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  assert.ok(taxLines(read(posted, 'account.move', doc.id)).some((item) => item.tax_id === c1 && item.group_tax_id === group));
  assert.doesNotThrow(() => applyDiff(doc.db, diffDb(doc.db, posted), { isAdmin: true }));
});

test('a mapped product group is not mapped a second time', () => {
  const { db, c1, c2, group } = groupTaxDb();
  const fp = create(db, 'account.fiscal.position', { name: 'Chained tax mappings' });
  const dest = create(fp.db, 'account.tax', { name: 'Mapped group', amount_type: 'group', type_tax_use: 'sale', children_tax_ids: [c1], fiscal_position_ids: [fp.id], original_tax_ids: [group] });
  const third = create(dest.db, 'account.tax', { name: 'Further group', amount_type: 'group', type_tax_use: 'sale', children_tax_ids: [c2], fiscal_position_ids: [fp.id], original_tax_ids: [dest.id] });
  const configured = write(third.db, 'product', 1, { taxes_id: [group] });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ product_id: 1, qty: 1, price_unit: 100, discount: 0 }, 'product_id', configured, { move_type: 'out_invoice', company_id: 1, fiscal_position_id: fp.id });
  const doc = create(configured, 'account.move', { move_type: 'out_invoice', partner_id: 5, fiscal_position_id: fp.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  assert.ok(taxLines(read(posted, 'account.move', doc.id)).some((item) => item.tax_id === c1 && item.group_tax_id === dest.id));
  assert.doesNotThrow(() => applyDiff(doc.db, diffDb(doc.db, posted), { isAdmin: true }));
});

test('a schema 97 draft with legacy group snapshots can be posted after upgrade', () => {
  const { db, c1, group } = groupTaxDb();
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const legacy = { ...doc.db, schema_version: 97, records: { ...doc.db.records, 'account.move': doc.db.records['account.move'].map((move) => move.id === doc.id ? { ...move, invoice_line_ids: move.invoice_line_ids.map((item) => ({ ...item, tax_breakdown: item.tax_breakdown.map(({ group_tax_id: _group, ...tax }) => tax) })) } : move) } };
  const migrated = migrate(legacy);
  const posted = postMove(migrated, doc.id);
  assert.ok(taxLines(read(posted, 'account.move', doc.id)).some((item) => item.tax_id === c1 && item.group_tax_id === group));
  assert.doesNotThrow(() => applyDiff(migrated, diffDb(migrated, posted), { isAdmin: true }));
});

test('zero-rate grouped tax keeps its originator in the tax report', () => {
  let db = seed();
  const zero = create(db, 'account.tax', { name: 'Zero child', amount_type: 'percent', amount: 0, type_tax_use: 'sale' });
  const group = create(zero.db, 'account.tax', { name: 'Zero group', amount_type: 'group', type_tax_use: 'sale', children_tax_ids: [zero.id] });
  db = group.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const item = read(posted, 'account.move', doc.id).line_ids.find((entry) => entry.tax_zero && entry.tax_id === zero.id);
  assert.equal(item.group_tax_id, group.id);
  const row = taxesByTax(posted, { from: '2026-03-01', to: '2026-03-01', taxIds: [group.id] }).find((r) => r.tax_id === group.id);
  assert.equal(row?.base, 100);
});

test('grouped tax reports count distinct equal source lines once each', () => {
  const { db, group } = groupTaxDb();
  const makeLine = () => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(), makeLine()] });
  const posted = postMove(doc.db, doc.id);
  assert.equal(taxesByTax(posted, { from: '2026-03-01', to: '2026-03-01' }).find((row) => row.tax_id === group)?.base, 200);
  assert.equal(journalAudit(posted, { from: '2026-03-01', to: '2026-03-01', companyId: 1 }).flatMap((section) => section.taxes).find((tax) => tax.tax_id === group)?.base, 200);
});

test('grouped tax bases exclude a separately applied copy of a child', () => {
  const { db, c1, group } = groupTaxDb();
  const makeLine = (id, price) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: price, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(group, 100), makeLine(c1, 50)] });
  const posted = postMove(doc.db, doc.id);
  const rows = taxesByTax(posted, { from: '2026-03-01', to: '2026-03-01' });
  assert.equal(rows.find((row) => row.tax_id === group)?.base, 100);
  assert.equal(rows.find((row) => row.tax_id === c1)?.base, 50);
});

test('partial and final payments release cash-basis tax for direct and grouped origins', () => {
  let db = seed();
  const transition = create(db, 'account.account', { code: '251199', name: 'Transition', account_type: 'liability_current', company_id: 1 });
  const child = create(transition.db, 'account.tax', { name: 'Cash child', type_tax_use: 'sale', amount_type: 'percent', amount: 10, company_id: 1, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, ...defaultTaxRepartitionLines(accountId(transition.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'Cash group', type_tax_use: 'sale', amount_type: 'group', company_id: 1, children_tax_ids: [child.id] });
  const unrelated = create(group.db, 'account.tax', { name: 'Unrelated group', type_tax_use: 'sale', amount_type: 'group', company_id: 1, children_tax_ids: [child.id] });
  db = unrelated.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const reset = resetMove(posted, doc.id).db;
  const reposted = postMove(reset, doc.id);
  assert.doesNotThrow(() => applyDiff(reset, diffDb(reset, reposted), { isAdmin: true }));
  const note = creditNote(posted, read(posted, 'account.move', doc.id));
  const notePosted = postMove(note.db, note.id);
  const notePartial = payMove(notePosted, note.id, 110, '2026-03-02');
  const notePaid = payMove(notePartial, note.id, 110, '2026-03-03');
  const noteBalance = notePaid.records['account.move'].filter((move) => move.id === note.id || move.cash_basis_origin_move_id === note.id).flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(noteBalance * 100), 0);
  assert.doesNotThrow(() => applyDiff(notePartial, diffDb(notePartial, notePaid), { isAdmin: true }));
  assert.throws(() => create(posted, 'account.move', { move_type: 'entry', state: 'draft', partner_id: 5, tax_origin_move_id: doc.id, line_ids: [{ account_id: accountId(posted, '251000'), tax_id: child.id, group_tax_id: child.id, tax_name: 'Cash child', credit: 1 }] }), /Originator group of taxes/);
  assert.throws(() => create(posted, 'account.move', { move_type: 'entry', state: 'draft', partner_id: 5, tax_origin_move_id: doc.id, line_ids: [{ account_id: accountId(posted, '251000'), tax_id: child.id, group_tax_id: child.id, tax_name: 'Cash child', credit: 1 }] }, { internal: true }), /Originator group of taxes/);
  assert.throws(() => create(posted, 'account.move', { move_type: 'entry', state: 'draft', partner_id: 5, tax_origin_move_id: doc.id, line_ids: [{ account_id: accountId(posted, '400000'), tax_ids: [unrelated.id], debit: 1 }, { account_id: accountId(posted, '251000'), tax_id: child.id, group_tax_id: unrelated.id, tax_name: 'Cash child', credit: 1 }] }), /Originator group of taxes/);
  const partial = payMove(posted, doc.id, 110, '2026-03-02');
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, partial), { isAdmin: true }));
  const payment = search(partial, 'account.payment').find((entry) => entry.invoice_id === doc.id && entry.state === 'posted');
  const reversed = reversePayment(partial, payment, '2026-03-04');
  const reversalBalance = reversed.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(reversalBalance * 100), -2000);
  assert.doesNotThrow(() => applyDiff(partial, diffDb(partial, reversed), { isAdmin: true }));
  const repaid = payMove(reversed, doc.id, 110, '2026-03-05');
  const repaidFinal = payMove(repaid, doc.id, 110, '2026-03-06');
  const repaidBalance = repaidFinal.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(repaidBalance * 100), 0);
  const legacy = { ...partial, records: { ...partial.records, 'account.move': partial.records['account.move'].map((move) => move.cash_basis_origin_move_id === doc.id ? { ...move, line_ids: move.line_ids.map(({ group_tax_id: _group, ...line }) => line) } : move) } };
  const preUpgrade = { ...partial, records: { ...partial.records, 'account.move': partial.records['account.move'].map((move) => {
    if (move.cash_basis_origin_move_id !== doc.id) return move;
    const { tax_origin_move_id: _origin, ...release } = move;
    return release;
  }) } };
  const preUpgradePayment = search(preUpgrade, 'account.payment').find((entry) => entry.invoice_id === doc.id && entry.state === 'posted');
  const preUpgradeReversed = reversePayment(preUpgrade, preUpgradePayment, '2026-03-04');
  assert.doesNotThrow(() => applyDiff(preUpgrade, diffDb(preUpgrade, preUpgradeReversed), { isAdmin: true }));
  const legacyPaid = payMove(legacy, doc.id, 110, '2026-03-03');
  const legacyBalance = legacyPaid.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(legacyBalance * 100), 0);
  let taxRowsSeen = 0, transitionRowsSeen = 0;
  const fractionalLegacy = { ...legacy, records: { ...legacy.records, 'account.move': legacy.records['account.move'].map((move) => move.cash_basis_origin_move_id === doc.id ? { ...move, line_ids: move.line_ids.map((line) => {
    if (line.tax_id === child.id && line.tax_grid_release) return { ...line, credit: taxRowsSeen++ === 0 ? 0.01 : 0 };
    if (line.account_id === transition.id && line.debit) return { ...line, debit: transitionRowsSeen++ === 0 ? 0.01 : 0 };
    return line;
  }) } : move) } };
  const fractionalPaid = payMove(fractionalLegacy, doc.id, 110, '2026-03-03');
  const fractionalBalance = fractionalPaid.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(fractionalBalance * 100), 0);
  const paid = payMove(partial, doc.id, 110, '2026-03-03');
  const release = paid.records['account.move'].find((move) => move.cash_basis_origin_move_id === doc.id && move.date === '2026-03-03');
  const forged = { ...paid, records: { ...paid.records, 'account.move': paid.records['account.move'].map((move) => move.id === release.id ? { ...move, line_ids: move.line_ids.map((line) => line.group_tax_id === group.id ? { ...line, group_tax_id: unrelated.id } : line.account_id === transition.id ? { ...line, tax_ids: [unrelated.id] } : line) } : move) } };
  assert.throws(() => applyDiff(partial, diffDb(partial, forged), { isAdmin: true, internal: true }), /Originator group of taxes|System-generated status/);
  const balance = paid.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  assert.doesNotThrow(() => applyDiff(partial, diffDb(partial, paid), { isAdmin: true }));
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
  assert.doesNotThrow(() => applyDiff(db, diffDb(db, paid), { isAdmin: true }));
  const firstRelease = paid.records['account.move'].find((move) => move.cash_basis_origin_move_id === doc.id && move.date === '2026-03-02');
  const forgedFirst = { ...paid, records: { ...paid.records, 'account.move': paid.records['account.move'].map((move) => move.id === firstRelease.id ? { ...move, system_generated: false, line_ids: move.line_ids.map((line) => line.group_tax_id === group.id ? { ...line, credit: (line.credit || 0) + 1 } : line.account_id === transition.id && line.debit ? { ...line, debit: line.debit + 1 } : line) } : move) } };
  assert.throws(() => applyDiff(posted, diffDb(posted, forgedFirst), { isAdmin: true, internal: true }), /System-generated status/);
});

test('company 2 foreign-currency cash-basis groups sharing a child settle independently', () => {
  const company = createCompany(seed(), { name: 'Cash basis company 2' });
  const eur = create(company.db, 'res.currency', { name: 'Cash basis EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const transition = create(eur.db, 'account.account', { code: '251199', name: 'Company 2 transition', account_type: 'liability_current', company_id: company.id });
  const childId = read(transition.db, 'res.company', company.id).account_sale_tax_id;
  const configured = write(transition.db, 'account.tax', childId, { amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id });
  const first = create(configured, 'account.tax', { name: 'Company 2 group A', company_id: company.id, type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [childId] });
  const second = create(first.db, 'account.tax', { name: 'Company 2 group B', company_id: company.id, type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [childId] });
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [id] }, 'tax_ids', second.db, { move_type: 'out_invoice', company_id: company.id, currency_id: eur.id });
  const doc = create(second.db, 'account.move', { move_type: 'out_invoice', company_id: company.id, currency_id: eur.id, partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(first.id), makeLine(second.id)] });
  const posted = postMove(doc.db, doc.id);
  const partial = payMove(posted, doc.id, 110, '2026-03-02');
  const paid = payMove(partial, doc.id, 110, '2026-03-03');
  const balance = paid.records['account.move'].filter((move) => move.state === 'posted' && move.company_id === company.id).flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  assert.doesNotThrow(() => applyDiff(partial, diffDb(partial, paid), { isAdmin: true }));
});

test('global rounding allocates the shared child tax cent across origins', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const child = create(db, 'account.tax', { name: 'Small VAT', type_tax_use: 'sale', amount_type: 'percent', amount: 10, ...defaultTaxRepartitionLines(accountId(db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'Small group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  db = group.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.04, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const move = read(posted, 'account.move', doc.id);
  assert.equal(move.amount_total, 0.09);
  assert.equal(Math.round(taxLines(move).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100), 1);
  assert.doesNotThrow(() => applyDiff(doc.db, diffDb(doc.db, posted), { isAdmin: true }));
});

test('foreign-currency global rounding agrees on invoice and credit note tax', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const eur = create(db, 'res.currency', { name: 'EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const child = create(eur.db, 'account.tax', { name: 'FX small VAT', type_tax_use: 'sale', amount_type: 'percent', amount: 10, ...defaultTaxRepartitionLines(accountId(eur.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'FX small group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  db = group.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.04, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const invoice = read(posted, 'account.move', doc.id);
  assert.equal(invoice.amount_tax, 0.01);
  assert.equal(invoice.amount_total, 0.09);
  assert.equal(Math.round(taxLines(invoice).reduce((sum, line) => sum + (line.amount_currency || 0), 0) * 100), -1);
  assert.equal(Math.round(taxLines(invoice).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100), 1);
  const refund = creditNote(posted, invoice);
  const refunded = postMove(refund.db, refund.id);
  const credit = read(refunded, 'account.move', refund.id);
  assert.equal(credit.amount_tax, 0.01);
  assert.equal(Math.round(taxLines(credit).reduce((sum, line) => sum + (line.amount_currency || 0), 0) * 100), 1);
  assert.equal(Math.round(taxLines(credit).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0) * 100), 1);
  assert.doesNotThrow(() => applyDiff(refund.db, diffDb(refund.db, refunded), { isAdmin: true }));
});

test('an early-payment discount retains and validates the grouped tax origin', () => {
  const { db, c1, group } = groupTaxDb();
  const term = create(db, 'account.payment.term', { name: 'Included 2%', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'included' });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group] }, 'tax_ids', term.db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(term.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_payment_term_id: term.id, invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const paid = payWithDiscount(posted, doc.id, 107.8, '2026-03-05');
  const invoice = read(paid, 'account.move', doc.id);
  const discount = read(paid, 'account.move', invoice.payments.find((payment) => payment.discount).move_id);
  assert.ok(discount.line_ids.some((item) => item.tax_id === c1 && item.group_tax_id === group));
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
  const payment = search(paid, 'account.payment').find((item) => item.invoice_id === doc.id && item.state === 'posted');
  const reversed = reversePayment(paid, payment, '2026-03-06');
  assert.doesNotThrow(() => applyDiff(paid, diffDb(paid, reversed), { isAdmin: true }));
  const forged = { ...paid, records: { ...paid.records, 'account.move': paid.records['account.move'].map((move) => move.id === discount.id ? { ...move, line_ids: move.line_ids.map((item) => item.group_tax_id === group ? { ...item, group_tax_id: c1 } : item) } : move) } };
  assert.throws(() => applyDiff(posted, diffDb(posted, forged), { isAdmin: true, internal: true }), /Originator group of taxes/);
});


test('settlement and reversal retain the posted group after its children change', () => {
  const { db, c2, group } = groupTaxDb();
  const term = create(db, 'account.payment.term', { name: 'Historical discount', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'included' });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [group] }, 'tax_ids', term.db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(term.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_payment_term_id: term.id, invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const changed = write(posted, 'account.tax', group, { children_tax_ids: [c2] });
  const paid = payWithDiscount(changed, doc.id, 107.8, '2026-03-05');
  assert.doesNotThrow(() => applyDiff(changed, diffDb(changed, paid), { isAdmin: true }));
  const payment = search(paid, 'account.payment').find((item) => item.invoice_id === doc.id && item.state === 'posted');
  const reversed = reversePayment(paid, payment, '2026-03-06');
  assert.doesNotThrow(() => applyDiff(paid, diffDb(paid, reversed), { isAdmin: true }));
});


test('storno payment discount reversal syncs', () => {
  const fixture = groupTaxDb();
  const db = write(fixture.db, 'res.company', 1, { account_storno: true });
  const term = create(db, 'account.payment.term', { name: 'Storno discount', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'included' });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, discount: 0, tax_ids: [fixture.group] }, 'tax_ids', term.db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(term.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_payment_term_id: term.id, invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const paid = payWithDiscount(posted, doc.id, 107.8, '2026-03-05');
  const payment = search(paid, 'account.payment').find((item) => item.invoice_id === doc.id && item.state === 'posted');
  const reversed = reversePayment(paid, payment, '2026-03-06');
  assert.doesNotThrow(() => applyDiff(paid, diffDb(paid, reversed), { isAdmin: true }));
});


test('foreign tax conversion rounds the combined child before allocating origins', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const eur = create(db, 'res.currency', { name: 'FX allocation EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const child = create(eur.db, 'account.tax', { name: 'FX allocation child', type_tax_use: 'sale', amount_type: 'percent', amount: 10, ...defaultTaxRepartitionLines(accountId(eur.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'FX allocation group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  db = group.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.10, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const move = read(posted, 'account.move', doc.id);
  assert.equal(move.amount_tax, 0.02);
  assert.equal(Math.round(taxLines(move).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100), 1);
  assert.doesNotThrow(() => applyDiff(doc.db, diffDb(doc.db, posted), { isAdmin: true }));
});


test('globally rounded cash basis clears the posted transition cent', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const transition = create(db, 'account.account', { code: '251198', name: 'Small transition', account_type: 'liability_current', company_id: 1 });
  const child = create(transition.db, 'account.tax', { name: 'Small cash child', type_tax_use: 'sale', amount_type: 'percent', amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, ...defaultTaxRepartitionLines(accountId(transition.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'Small cash group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  db = group.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.04, discount: 0, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const paid = payMove(posted, doc.id, 0.09, '2026-03-02');
  const balance = paid.records['account.move'].filter((move) => move.state === 'posted').flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  assert.equal(Math.round(taxesByTax(paid, { from: '2026-03-01', to: '2026-03-02' }).reduce((sum, row) => sum + row.tax, 0) * 100), 1);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
});


test('legacy cash-basis write-off release reverses locally and through sync', () => {
  let db = seed();
  const cash = search(db, 'account.tax').find((tax) => tax.name === 'VAT 14% (Cash Basis)' && tax.type_tax_use === 'sale');
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, tax_ids: [cash.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const settled = settleWriteoff(posted, doc.id, 114, 114, '2026-03-02', { accountId: accountId(posted, '600000'), label: 'Write-off' });
  const legacy = { ...settled.db, records: { ...settled.db.records, 'account.move': settled.db.records['account.move'].map((move) => {
    if (move.cash_basis_origin_move_id !== doc.id) return move;
    const { tax_origin_move_id: _origin, ...release } = move;
    return release;
  }) } };
  const reversed = reverseWriteoff(legacy, doc.id, settled.id, '2026-03-03');
  assert.equal(read(reversed, 'account.move', doc.id).payments[0].reversed, true);
  assert.doesNotThrow(() => applyDiff(legacy, diffDb(legacy, reversed), { isAdmin: true }));
});

test('cash-basis settlement and reversal survive a changed tax group', () => {
  let db = seed();
  const cash = search(db, 'account.tax').find((tax) => tax.name === 'VAT 14% (Cash Basis)' && tax.type_tax_use === 'sale');
  const replacement = search(db, 'account.tax').find((tax) => tax.name === 'VAT 14%' && tax.type_tax_use === 'sale');
  const group = create(db, 'account.tax', { name: 'Historical cash group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [cash.id] });
  db = group.db;
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, tax_ids: [group.id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  const posted = postMove(doc.db, doc.id);
  const changed = write(posted, 'account.tax', group.id, { children_tax_ids: [replacement.id] });
  const paid = payMove(changed, doc.id, 114, '2026-03-02');
  assert.doesNotThrow(() => applyDiff(changed, diffDb(changed, paid), { isAdmin: true }));
  const payment = search(paid, 'account.payment').find((item) => item.invoice_id === doc.id && item.state === 'posted');
  const reversed = reversePayment(paid, payment, '2026-03-03');
  assert.doesNotThrow(() => applyDiff(paid, diffDb(paid, reversed), { isAdmin: true }));
});


test('foreign cash basis clears transition with two tax repartition accounts', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const eur = create(db, 'res.currency', { name: 'Split cash EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const transition = create(eur.db, 'account.account', { code: '251198', name: 'Split cash transition', account_type: 'liability_current', company_id: 1 });
  const second = create(transition.db, 'account.account', { code: '251197', name: 'Split cash second', account_type: 'liability_current', company_id: 1 });
  const rep = [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 50, account_id: accountId(second.db, '251000') }, { repartition_type: 'tax', factor_percent: 50, account_id: second.id }];
  const child = create(second.db, 'account.tax', { name: 'Split cash child', type_tax_use: 'sale', amount_type: 'percent', amount: 20, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, invoice_repartition_line_ids: rep, refund_repartition_line_ids: rep });
  const group = create(child.db, 'account.tax', { name: 'Split cash group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  db = group.db;
  const makeLine = (id, price) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: price, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [makeLine(child.id, 0.10), makeLine(group.id, 0.10)] });
  const posted = postMove(doc.db, doc.id);
  const amount = read(posted, 'account.move', doc.id).amount_total;
  const partial = payMove(posted, doc.id, amount / 2, '2026-03-02');
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, partial), { isAdmin: true }));
  const paid = payMove(partial, doc.id, amount / 2, '2026-03-03');
  const balance = paid.records['account.move'].filter((move) => move.id === doc.id || move.cash_basis_origin_move_id === doc.id).flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  const releases = paid.records['account.move'].filter((move) => move.cash_basis_origin_move_id === doc.id);
  for (const origin of [null, group.id]) {
    const actual = releases.flatMap((move) => move.line_ids).filter((line) => line.tax_id === child.id && (line.group_tax_id ?? null) === origin).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0);
    assert.equal(Math.round(actual * 100), 1);
  }
  assert.doesNotThrow(() => applyDiff(partial, diffDb(partial, paid), { isAdmin: true }));
});


test('foreign mixed discount keeps combined tax through posting refund and payment', () => {
  let db = write(seed(), 'res.company', 1, { tax_calculation_rounding_method: 'round_globally' });
  const eur = create(db, 'res.currency', { name: 'Discount FX EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const child = create(eur.db, 'account.tax', { name: 'Discount FX child', type_tax_use: 'sale', amount_type: 'percent', amount: 10, ...defaultTaxRepartitionLines(accountId(eur.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'Discount FX group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  const term = create(group.db, 'account.payment.term', { name: 'Mixed FX 10%', early_discount: true, discount_percent: 10, discount_days: 10, discount_tax_computation: 'mixed' });
  db = term.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.10, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_payment_term_id: term.id, invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  const invoice = read(posted, 'account.move', doc.id);
  assert.equal(Math.round(taxLines(invoice).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100), 1);
  const note = creditNote(posted, invoice);
  const refunded = postMove(note.db, note.id);
  assert.equal(Math.round(taxLines(read(refunded, 'account.move', note.id)).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0) * 100), 1);
  assert.doesNotThrow(() => applyDiff(note.db, diffDb(note.db, refunded), { isAdmin: true }));
  const paid = payMove(posted, doc.id, invoice.amount_total, '2026-03-20');
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
});


test('foreign cash-basis early discount releases tax for direct and grouped origins', () => {
  const base = seed();
  const eur = create(base, 'res.currency', { name: 'Early cash EUR', rate_ids: [{ date: '2026-01-01', rate: 2 }] });
  const transition = create(eur.db, 'account.account', { code: '251196', name: 'Early cash transition', account_type: 'liability_current', company_id: 1 });
  const child = create(transition.db, 'account.tax', { name: 'Early cash child', type_tax_use: 'sale', amount_type: 'percent', amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, ...defaultTaxRepartitionLines(accountId(transition.db, '251000'), []) });
  const group = create(child.db, 'account.tax', { name: 'Early cash group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  const term = create(group.db, 'account.payment.term', { name: 'Early cash 2%', early_discount: true, discount_percent: 2, discount_days: 10, discount_tax_computation: 'included' });
  const db = term.db;
  const makeLine = (id) => models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 100, tax_ids: [id] }, 'tax_ids', db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_payment_term_id: term.id, invoice_line_ids: [makeLine(child.id), makeLine(group.id)] });
  const posted = postMove(doc.db, doc.id);
  assert.doesNotThrow(() => applyDiff(doc.db, diffDb(doc.db, posted), { isAdmin: true }));
  const paid = payWithDiscount(posted, doc.id, 215.6, '2026-03-05');
  const invoice = read(paid, 'account.move', doc.id);
  assert.ok(invoice.payments.some((payment) => payment.discount));
  assert.ok(invoice.payments.some((payment) => payment.cash_basis_move_id));
  const releases = invoice.payments.map((payment) => read(paid, 'account.move', payment.cash_basis_move_id)).filter(Boolean);
  for (const origin of [null, group.id]) {
    assert.ok(releases.some((move) => move.line_ids.some((line) => line.tax_id === child.id && (line.group_tax_id ?? null) === origin && line.tax_grid_release)));
  }
  const relatedIds = new Set([doc.id, ...invoice.payments.flatMap((payment) => [payment.move_id, payment.cash_basis_move_id])]);
  const balance = paid.records['account.move'].filter((move) => relatedIds.has(move.id)).flatMap((move) => move.line_ids ?? []).filter((line) => line.account_id === transition.id).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
});


function smallSplitCashFixture(factors, tagged = false) {
  const base = seed();
  const eur = create(base, 'res.currency', { name: `Split rate ${tagged ? 3 : 2}`, rate_ids: [{ date: '2026-01-01', rate: tagged ? 3 : 2 }] });
  const transition = create(eur.db, 'account.account', { code: '251186', name: 'Small split transition', account_type: 'liability_current', company_id: 1 });
  const tagA = create(transition.db, 'account.account.tag', { name: 'First split tag', applicability: 'taxes' });
  const tagB = create(tagA.db, 'account.account.tag', { name: 'Other split tag', applicability: 'taxes' });
  let db = tagB.db;
  const accounts = factors.map((_, index) => { const made = create(db, 'account.account', { code: `25118${index}`, name: `Small split ${index}`, account_type: 'liability_current', company_id: 1 }); db = made.db; return made.id; });
  const rows = [{ repartition_type: 'base', factor_percent: 100 }, ...factors.map((factor, index) => ({ repartition_type: 'tax', factor_percent: factor, account_id: accounts[index], tag_ids: tagged ? [index === 0 ? tagA.id : tagB.id] : [] }))];
  const tax = create(db, 'account.tax', { name: 'Small split cash', type_tax_use: 'sale', amount_type: 'percent', amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const line = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0.4, tax_ids: [tax.id] }, 'tax_ids', tax.db, { move_type: 'out_invoice', company_id: 1, currency_id: eur.id });
  const doc = create(tax.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, currency_id: eur.id, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [line] });
  return { posted: postMove(doc.db, doc.id), id: doc.id, accounts, transition: transition.id, tagB: tagB.id };
}

test('cash-basis shared-tag zero splits release the posted cent', () => {
  const { posted, id, transition, tagB } = smallSplitCashFixture([50, 25, 25], true);
  const paid = payMove(posted, id, read(posted, 'account.move', id).amount_total, '2026-03-02');
  const releases = paid.records['account.move'].filter((move) => move.cash_basis_origin_move_id === id).flatMap((move) => move.line_ids);
  assert.equal(Math.round(releases.filter((line) => line.tax_tag_ids?.includes(tagB)).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100), 1);
  const balance = [read(paid, 'account.move', id).line_ids, releases].flat().filter((line) => line.account_id === transition).reduce((sum, line) => sum + (line.debit || 0) - (line.credit || 0), 0);
  assert.equal(Math.round(balance * 100), 0);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
});

test('cash-basis allocation does not reverse a positive split', () => {
  const { posted, id, accounts } = smallSplitCashFixture([25, 25, 25, 25]);
  const paid = payMove(posted, id, read(posted, 'account.move', id).amount_total, '2026-03-02');
  const lines = paid.records['account.move'].filter((move) => move.cash_basis_origin_move_id === id).flatMap((move) => move.line_ids).filter((line) => accounts.includes(line.account_id));
  assert.ok(lines.every((line) => !line.debit));
  assert.equal(Math.round(lines.reduce((sum, line) => sum + (line.credit || 0), 0) * 100), 2);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
});


test('free grouped fixed cash tax with offsetting splits releases on payment', () => {
  const base = seed();
  const positive = accountId(base, '251000');
  const negative = create(base, 'account.account', { code: '251187', name: 'Free offset tax', account_type: 'liability_current', company_id: 1 });
  const rows = [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 100, account_id: positive }, { repartition_type: 'tax', factor_percent: -100, account_id: negative.id }];
  const child = create(negative.db, 'account.tax', { name: 'Free fixed cash', type_tax_use: 'sale', amount_type: 'fixed', amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: accountId(base, '251100'), invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const group = create(child.db, 'account.tax', { name: 'Free fixed group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  const free = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0, tax_ids: [group.id] }, 'tax_ids', group.db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(group.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [free, { qty: 1, price_unit: 100 }] });
  const posted = postMove(doc.db, doc.id);
  const paid = payMove(posted, doc.id, 100, '2026-03-02');
  const release = paid.records['account.move'].find((move) => move.cash_basis_origin_move_id === doc.id);
  assert.equal(release.line_ids.find((line) => line.account_id === positive).credit, 10);
  assert.equal(release.line_ids.find((line) => line.account_id === negative.id).debit, 10);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
  const payment = search(paid, 'account.payment').find((item) => item.invoice_id === doc.id && item.state === 'posted');
  const reversed = reversePayment(paid, payment, '2026-03-03');
  assert.doesNotThrow(() => applyDiff(paid, diffDb(paid, reversed), { isAdmin: true }));
  const taxReversal = reversed.records['account.move'].find((move) => move.reversed_entry_id === release.id);
  const independent = { ...paid, records: { ...paid.records, 'account.move': [...paid.records['account.move'], taxReversal] } };
  assert.throws(() => applyDiff(paid, diffDb(paid, independent), { isAdmin: true }), /revers|workflow/i);
  const duplicate = { ...reversed, records: { ...reversed.records, 'account.move': [...reversed.records['account.move'], { ...taxReversal, id: taxReversal.id + 1000, name: `${taxReversal.name}-duplicate` }] } };
  assert.throws(() => applyDiff(paid, diffDb(paid, duplicate), { isAdmin: true }), /revers|workflow/i);
  const writtenOff = settleWriteoff(posted, doc.id, 100, 100, '2026-03-02', { accountId: accountId(posted, '600000'), label: 'Netted write-off' });
  const reversedWriteoff = reverseWriteoff(writtenOff.db, doc.id, writtenOff.id, '2026-03-03');
  assert.doesNotThrow(() => applyDiff(writtenOff.db, diffDb(writtenOff.db, reversedWriteoff), { isAdmin: true }));
  for (const badLines of [
    release.line_ids.map((line) => line.group_tax_id === group.id && line.account_id === positive ? { ...line, account_id: accountId(posted, '600000') } : line),
    release.line_ids.map((line) => line.group_tax_id === group.id ? { ...line, debit: line.credit, credit: line.debit } : line),
    release.line_ids.map((line) => line.group_tax_id === group.id ? { ...line, debit: line.debit ? 11 : 0, credit: line.credit ? 11 : 0 } : line),
  ]) {
    assert.throws(() => create(posted, 'account.move', { move_type: 'entry', state: 'draft', company_id: 1, partner_id: 5, cash_basis_origin_move_id: doc.id, tax_origin_move_id: doc.id, line_ids: badLines }), /Originator group of taxes/);
    const forged = { ...paid, records: { ...paid.records, 'account.move': paid.records['account.move'].map((move) => move.id === release.id ? { ...move, line_ids: badLines } : move) } };
    assert.throws(() => applyDiff(posted, diffDb(posted, forged), { isAdmin: true }), /Originator group of taxes|System-generated status/);
  }
});


test('netted cash-basis installments correct earlier rounding', () => {
  const base = seed();
  const positive = accountId(base, '251000');
  const negative = create(base, 'account.account', { code: '251187', name: 'Free offset tax', account_type: 'liability_current', company_id: 1 });
  const rows = [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 100, account_id: positive }, { repartition_type: 'tax', factor_percent: -100, account_id: negative.id }];
  const child = create(negative.db, 'account.tax', { name: 'Free fixed cash', type_tax_use: 'sale', amount_type: 'fixed', amount: 0.02, tax_exigibility: 'on_payment', cash_basis_transition_account_id: accountId(base, '251100'), invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const group = create(child.db, 'account.tax', { name: 'Free fixed group', type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  const free = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0, tax_ids: [group.id] }, 'tax_ids', group.db, { move_type: 'out_invoice', company_id: 1 });
  const doc = create(group.db, 'account.move', { move_type: 'out_invoice', partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [free, { qty: 1, price_unit: 100 }] });
  const posted = postMove(doc.db, doc.id);
  let current = posted;
  for (let i = 0; i < 4; i++) {
    const next = payMove(current, doc.id, 25, `2026-03-0${i + 2}`);
    assert.doesNotThrow(() => applyDiff(current, diffDb(current, next), { isAdmin: true }));
    current = next;
  }
  const lines = current.records['account.move'].filter((move) => move.cash_basis_origin_move_id === doc.id).flatMap((move) => move.line_ids);
  const balance = (id) => Math.round(lines.filter((line) => line.account_id === id).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100);
  assert.equal(balance(positive), 2);
  assert.equal(balance(negative.id), -2);
  const payments = search(current, 'account.payment').filter((payment) => payment.invoice_id === doc.id && payment.state === 'posted').slice(0, 3);
  for (const payment of payments) {
    const next = reversePayment(current, payment, '2026-03-07');
    assert.doesNotThrow(() => applyDiff(current, diffDb(current, next), { isAdmin: true }));
    current = next;
  }
  const repaid = payMove(current, doc.id, 75, '2026-03-08');
  assert.doesNotThrow(() => applyDiff(current, diffDb(current, repaid), { isAdmin: true }));
  const finalLines = repaid.records['account.move'].filter((move) => move.cash_basis_origin_move_id === doc.id).flatMap((move) => move.line_ids);
  const finalBalance = (id) => Math.round(finalLines.filter((line) => line.account_id === id).reduce((sum, line) => sum + (line.credit || 0) - (line.debit || 0), 0) * 100);
  assert.equal(finalBalance(positive), 2);
  assert.equal(finalBalance(negative.id), -2);
});


test('netted cash-basis group releases stay within their company', () => {
  const company = createCompany(seed(), { name: 'Netted cash company 2' });
  const positive = create(company.db, 'account.account', { code: '251191', name: 'Company 2 positive', account_type: 'liability_current', company_id: company.id });
  const negative = create(positive.db, 'account.account', { code: '251192', name: 'Company 2 negative', account_type: 'liability_current', company_id: company.id });
  const transition = create(negative.db, 'account.account', { code: '251193', name: 'Company 2 transition', account_type: 'liability_current', company_id: company.id });
  const rows = [{ repartition_type: 'base', factor_percent: 100 }, { repartition_type: 'tax', factor_percent: 100, account_id: positive.id }, { repartition_type: 'tax', factor_percent: -100, account_id: negative.id }];
  const child = create(transition.db, 'account.tax', { name: 'Company 2 fixed cash', company_id: company.id, type_tax_use: 'sale', amount_type: 'fixed', amount: 10, tax_exigibility: 'on_payment', cash_basis_transition_account_id: transition.id, invoice_repartition_line_ids: rows, refund_repartition_line_ids: rows });
  const group = create(child.db, 'account.tax', { name: 'Company 2 netted group', company_id: company.id, type_tax_use: 'sale', amount_type: 'group', children_tax_ids: [child.id] });
  const free = models['account.move'].fields.invoice_line_ids.onchange({ qty: 1, price_unit: 0, tax_ids: [group.id] }, 'tax_ids', group.db, { move_type: 'out_invoice', company_id: company.id });
  const doc = create(group.db, 'account.move', { move_type: 'out_invoice', company_id: company.id, partner_id: 5, invoice_date: '2026-03-01', date: '2026-03-01', invoice_line_ids: [free, { qty: 1, price_unit: 100 }] });
  const posted = postMove(doc.db, doc.id);
  const paid = payMove(posted, doc.id, 100, '2026-03-02');
  const release = paid.records['account.move'].find((move) => move.cash_basis_origin_move_id === doc.id);
  assert.equal(release.company_id, company.id);
  assert.equal(release.line_ids.find((line) => line.account_id === positive.id).credit, 10);
  assert.equal(release.line_ids.find((line) => line.account_id === negative.id).debit, 10);
  assert.doesNotThrow(() => applyDiff(posted, diffDb(posted, paid), { isAdmin: true }));
  const forgedMove = { ...release, company_id: 1 };
  assert.throws(() => create(posted, 'account.move', { ...forgedMove, id: undefined, state: 'draft', system_generated: false }), /company|Originator group/i);
  const forged = { ...paid, records: { ...paid.records, 'account.move': paid.records['account.move'].map((move) => move.id === release.id ? forgedMove : move) } };
  assert.throws(() => applyDiff(posted, diffDb(posted, forged), { isAdmin: true }), /company|Originator group|System-generated/i);
});
