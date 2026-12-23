import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { setupDom, find } from './test-support/dom.js';
import { models, menusFor } from './models/index.js';
import { aggregate, applyFilters, create, read, search, unlink, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { seed } from './seed.js';
import { duplicateValues } from './duplicate.js';
import { importCsvRows } from './csv.js';
import { convertLead } from './models/crm.js';
import { addDays, today } from './models/common.js';

register(new URL('../scripts/jsx-loader.mjs', import.meta.url));

const button = (label) => models['crm.lead'].form.buttons.find((b) => b.label === label);
const press = (db, id, label, values) => {
  const b = button(label);
  return b.run ? b.run(db, read(db, 'crm.lead', id), values).db : write(db, 'crm.lead', id, b.vals);
};
const lead = (db, id) => read(db, 'crm.lead', id);
const filtered = (db, id) => applyFilters('crm.lead', search(db, 'crm.lead', { includeArchived: true }), [id], db).map((l) => l.id);
/** The seed plus a custom won stage that comes after nothing by id and an open one, and one opportunity. */
const fixture = (vals = {}) => {
  let db = write(seed(), 'crm.stage', 4, { name: 'Signed' });
  const extra = create(db, 'crm.stage', { name: 'Negotiation', sequence: 3 });
  const made = create(extra.db, 'crm.lead', { name: 'Deal', stage_id: 1, expected_revenue: 1000, date_deadline: addDays(today(), -5), ...vals });
  return { db: made.db, id: made.id, open: extra.id, won: 4 };
};

test('lifecycle: a manual probability survives open stages, won locks it, lost and restore re-decide it', () => {
  const { db, id, open, won } = fixture({ type: 'lead', probability: 80 });
  assert.equal(lead(db, id).date_closed, undefined);
  assert.ok(filtered(db, 'overdue').includes(id));
  let cur = convertLead(db, lead(db, id));
  assert.equal(lead(cur, id).date_conversion, today());

  cur = write(cur, 'crm.lead', id, { date_last_stage_update: addDays(today(), -9) });
  cur = write(cur, 'crm.lead', id, { stage_id: 1 });
  assert.equal(lead(cur, id).date_last_stage_update, addDays(today(), -9), 'same stage is no move');
  cur = write(cur, 'crm.lead', id, { stage_id: open });
  assert.equal(lead(cur, id).probability, 80);
  assert.equal(lead(cur, id).date_last_stage_update, today());
  assert.equal(lead(cur, id).prorated_revenue, 800);

  const signed = write(cur, 'crm.lead', id, { stage_id: won });
  assert.equal(lead(signed, id).probability, 100);
  assert.equal(lead(signed, id).date_closed, today());
  assert.equal(lead(signed, id).day_close, 0);
  assert.ok(!filtered(signed, 'overdue').includes(id), 'a won opportunity is not overdue');
  assert.equal(button('Lost').when(lead(signed, id), signed), false);
  assert.throws(() => press(signed, id, 'Lost', { lost_reason_id: 1 }), /not available/);
  assert.throws(() => write(signed, 'crm.lead', id, { active: false, lost_reason_id: 1 }), /Won stage/);
  assert.throws(() => write(signed, 'crm.lead', id, { probability: 40 }), /Won stage/);

  const back = write(signed, 'crm.lead', id, { stage_id: open });
  assert.ok(lead(back, id).probability < 100);
  assert.equal(lead(back, id).date_closed, null);

  const lost = press(back, id, 'Lost', { lost_reason_id: 1 });
  assert.equal(lead(lost, id).probability, 0);
  assert.equal(lead(lost, id).date_closed, today());
  assert.ok(filtered(lost, 'lost').includes(id));
  assert.equal(models['crm.lead'].filters.flat().find((f) => f.id === 'lost').includeArchived, true);

  const restored = press(lost, id, 'Restore');
  assert.ok(lead(restored, id).probability > 0);
  assert.equal(lead(restored, id).probability, lead(restored, id).automated_probability);
  assert.equal(lead(restored, id).date_closed, null);
  assert.equal(lead(restored, id).lost_reason_id, null);

  // Entering a won stage wins a lost opportunity, whichever way it gets there.
  const revived = write(lost, 'crm.lead', id, { stage_id: won });
  assert.deepEqual([lead(revived, id).active, lead(revived, id).probability, lead(revived, id).lost_reason_id], [true, 100, null]);
});

test('create, quick create and import into a won stage are won; probability stays within 0-100', () => {
  const { db, id, won } = fixture();
  const made = create(db, 'crm.lead', { name: 'Quick', stage_id: won, probability: 10 });
  assert.equal(lead(made.db, made.id).probability, 100);
  assert.equal(lead(made.db, made.id).date_closed, today());
  const imported = importCsvRows(db, 'crm.lead', {}, [['.id', 'Stage', 'Probability (%)'], [String(id), String(won), '30']]);
  assert.equal(lead(imported.db ?? imported, id).probability, 100);
  assert.throws(() => write(db, 'crm.lead', id, { probability: 150 }), /between 0 and 100/);
  assert.throws(() => create(db, 'crm.lead', { name: 'Bad', probability: -1 }), /between 0 and 100/);
  const copy = duplicateValues('crm.lead', lead(made.db, made.id), made.db);
  const dup = create(made.db, 'crm.lead', copy);
  assert.notEqual(lead(dup.db, dup.id).probability, 100);
  assert.equal(lead(dup.db, dup.id).date_closed, undefined);
  // Averaged, never summed.
  assert.equal(aggregate([{ probability: 20 }, { probability: 60 }], 'probability', 'crm.lead'), 40);
});

test('sync refuses a forged lost-while-won or out-of-range change, and old broken records stay repairable', () => {
  const { db, id, won, open } = fixture();
  const signed = write(db, 'crm.lead', id, { stage_id: won });
  const forge = (base, patch) => applyDiff(base, diffDb(base, {
    ...base, records: { ...base.records, 'crm.lead': base.records['crm.lead'].map((l) => (l.id === id ? { ...l, ...patch } : l)) },
  }));
  assert.throws(() => forge(signed, { active: false, lost_reason_id: 1 }), /Won stage/);
  assert.throws(() => forge(signed, { probability: 0 }), /Won stage/);
  // A change the server can finish itself is finished, not refused; a new record must already be consistent.
  assert.equal(lead(forge(db, { stage_id: won }), id).probability, 100);
  const added = create(db, 'crm.lead', { name: 'Offline', stage_id: won });
  assert.equal(lead(applyDiff(db, diffDb(db, added.db)), added.id).probability, 100);
  const bad = { ...added.db, records: { ...added.db.records, 'crm.lead': added.db.records['crm.lead'].map((l) => (l.id === added.id ? { ...l, probability: 5 } : l)) } };
  assert.throws(() => applyDiff(db, diffDb(db, bad)), /Won stage/);
  assert.throws(() => forge(db, { probability: 101 }), /between 0 and 100/);
  assert.equal(lead(applyDiff(db, diffDb(db, signed)), id).probability, 100);

  // Stored before these rules: lost while in the won stage, with an impossible automated score.
  const old = { ...db, records: { ...db.records, 'crm.lead': db.records['crm.lead'].map((l) => (l.id === id ? { ...l, stage_id: won, active: false, probability: 0, automated_probability: 150, lost_reason_id: 1 } : l)) } };
  assert.equal(lead(forge(old, { name: 'Renamed' }), id).name, 'Renamed');
  assert.equal(lead(write(old, 'crm.lead', id, { name: 'Renamed' }), id).name, 'Renamed');
  assert.equal(lead(press(old, id, 'Restore'), id).probability, 100);
  const moved = write(old, 'crm.lead', id, { stage_id: open });
  assert.deepEqual([lead(moved, id).active, lead(moved, id).probability], [false, 0]);
});

test('turning Is Won on or off on a stage updates the leads in it', () => {
  const { db, id, open } = fixture({ probability: 35 });
  const placed = write(db, 'crm.lead', id, { stage_id: open });
  const on = write(placed, 'crm.stage', open, { is_won: true });
  assert.deepEqual([lead(on, id).probability, lead(on, id).date_closed], [100, today()]);
  const off = write(on, 'crm.stage', open, { is_won: false });
  assert.ok(lead(off, id).probability < 100);
  assert.equal(lead(off, id).date_closed, null);
  assert.equal(lead(applyDiff(placed, diffDb(placed, on)), id).probability, 100);
  assert.equal(lead(applyDiff(on, diffDb(on, off)), id).probability, lead(off, id).probability);
});

test('a stage switched to won or back also covers leads another user added meanwhile', () => {
  const { db, id, open } = fixture({ probability: 35 });
  const placed = write(db, 'crm.lead', id, { stage_id: open });
  const diff = diffDb(placed, write(placed, 'crm.stage', open, { is_won: true }));
  const other = create(placed, 'crm.lead', { name: 'Meanwhile', stage_id: open, probability: 20 });
  const won = applyDiff(other.db, diff);
  assert.deepEqual([id, other.id].map((l) => [lead(won, l).probability, lead(won, l).date_closed]), [[100, today()], [100, today()]]);
  // And back: the lead won by someone else in the meantime is open again.
  const back = diffDb(won, write(won, 'crm.stage', open, { is_won: false }));
  const late = create(won, 'crm.lead', { name: 'Late', stage_id: open });
  const reopened = applyDiff(late.db, back);
  assert.ok(lead(reopened, late.id).probability < 100);
  assert.equal(lead(reopened, late.id).date_closed, null);
});

test('marking lost sets the probability to 0 whatever the same change says', () => {
  const { db, id } = fixture({ probability: 35 });
  const lost = write(db, 'crm.lead', id, { active: false, lost_reason_id: 1, probability: 60 });
  assert.deepEqual([lead(lost, id).probability, lead(lost, id).automated_probability], [0, 0]);
});

test('a new lead belongs to its creator, API leads to nobody, and assignment is dated', () => {
  const { db, id } = fixture();
  assert.equal(lead(db, id).user, 'Admin');
  assert.equal(lead(db, id).assign_date, today());
  assert.ok(filtered(db, 'mine').includes(id));
  const api = create(db, 'crm.lead', { name: 'Web', ...models['crm.lead'].creatorDefaults(db, {}, 'bot') });
  assert.equal(lead(api.db, api.id).user, '');
  assert.equal(lead(api.db, api.id).assign_date, undefined);
  const handed = write(api.db, 'crm.lead', api.id, { user: 'Omar Fathy' });
  assert.equal(lead(handed, api.id).assign_date, today());
  assert.equal(lead(write(handed, 'crm.lead', api.id, { user: '' }), api.id).assign_date, null);
});

test('reports count opportunities only; the contact button includes child contacts and lost opportunities', () => {
  const leaves = menusFor('crm').flatMap((m) => m.children ?? [m]);
  for (const key of ['analysis', 'forecast']) assert.equal(leaves.find((l) => l.key === key).domain({ type: 'lead' }), false, key);
  const forecast = leaves.find((l) => l.key === 'forecast');
  assert.deepEqual([forecast.groupBy, forecast.defaultFilters], [['date_deadline', 'stage_id'], ['upcoming']]);

  const company = create(seed(), 'res.partner', { name: 'Parent Co', is_company: true });
  const child = create(company.db, 'res.partner', { name: 'Child', parent_id: company.id });
  const a = create(child.db, 'crm.lead', { name: 'A', partner_id: child.id });
  const b = create(a.db, 'crm.lead', { name: 'B', partner_id: company.id });
  const raw = create(b.db, 'crm.lead', { name: 'Raw', partner_id: company.id, type: 'lead' });
  const db = press(raw.db, a.id, 'Lost', { lost_reason_id: 1 });
  const smart = models['res.partner'].form.smart.find((s) => s.label === 'Opportunities');
  const rec = read(db, 'res.partner', company.id);
  assert.equal(smart.value(db, rec), 2);
  assert.ok(smart.target(rec, db).includes(`rel=partner_id:${company.id},${child.id}`));
  // The number is that of the list the button opens: not archived without being lost, not another company's.
  const other = create(db, 'res.company', { name: 'Other Co' });
  const foreign = create(other.db, 'crm.lead', { name: 'C', partner_id: company.id, company_id: other.id });
  const kept = write(create(foreign.db, 'crm.lead', { name: 'D', partner_id: company.id, probability: 30 }).db, 'crm.lead', b.id, { active: false });
  assert.equal(smart.value(kept, rec), 2);
  assert.ok(unlink(db, 'crm.lead', [b.id]));
});

test('dashboard pipeline tiles count open opportunities only, and a same-column drop writes nothing', async () => {
  const { React, createRoot } = await (async () => {
    const { makeEl } = setupDom();
    globalThis.makeEl = makeEl;
    return { React: await import('react'), createRoot: (await import('react-dom/client')).createRoot };
  })();
  const store = await import('./store.js');
  await store.initStore();
  const { db, id, open } = fixture({ probability: 80, date_last_stage_update: addDays(today(), -9) });
  await store.commit(db);
  const { Kanban } = await import('./views/Kanban.jsx');
  const host = globalThis.makeEl('div');
  host.ownerDocument = globalThis.document;
  const root = createRoot(host);
  await React.act(async () => {
    root.render(React.createElement(Kanban, { db, model: 'crm.lead', records: [lead(db, id)], open: () => {}, groupBy: 'stage_id' }));
  });
  const props = (node) => node[Object.keys(node).find((key) => key.startsWith('__reactProps$'))];
  const columns = [];
  find(host, (n) => { if (n.tagName === 'SECTION') columns.push(n); return false; });
  const column = (name) => columns.find((c) => props(c)['aria-label'] === name);
  const drop = (name) => React.act(async () => props(column(name)).onDrop({ preventDefault() {}, dataTransfer: { getData: () => String(id) } }));
  const before = store.getDb();
  await drop('New');
  assert.equal(store.getDb(), before);
  await drop('Negotiation');
  assert.equal(store.getDb().records['crm.lead'].find((l) => l.id === id).stage_id, open);
  // The forecast groups by closing month: no quick create there, it would store a month as a date.
  await React.act(async () => {
    root.render(React.createElement(Kanban, { db, model: 'crm.lead', records: [lead(db, id)], open: () => {}, groupBy: 'date_deadline' }));
  });
  assert.equal(find(host, (n) => n.tagName === 'BUTTON' && props(n)?.['aria-label']?.startsWith('New')) ?? null, null);
  await React.act(async () => root.unmount());
});
