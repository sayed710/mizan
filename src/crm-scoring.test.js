import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { applyDiff, diffDb } from './sync.js';
import { MIN_TAG_LEADS, assignLeads, predictiveProbability, refreshProbabilities } from './models/crmteams.js';
import { MIGRATIONS } from './migrations.js';
import { restrictRecords } from './models/company.js';
import { seed } from './seed.js';

const NEW = 1;
const PROPOSITION = 3;
const WON = 4;

const noLeads = () => { const db = seed(); return { ...db, records: { ...db.records, 'crm.lead': [] } }; };
const addLeads = (db, n, vals) => {
  for (let i = 0; i < n; i += 1) db = create(db, 'crm.lead', { name: 'L', type: 'opportunity', user: '', ...vals }).db;
  return db;
};
const lost = { active: false, probability: 0 };

test('a won lead counts in every stage, so reaching a later stage never lowers the score', () => {
  const db = addLeads(addLeads(noLeads(), 5, { stage_id: WON }), 5, { ...lost, stage_id: PROPOSITION });
  const early = predictiveProbability(db, { stage_id: NEW });
  assert.equal(early, 50);
  assert.equal(predictiveProbability(db, { stage_id: PROPOSITION }), early);
});

test('a lost lead counts in its own stage and the earlier ones only', () => {
  let db = addLeads(noLeads(), 5, { stage_id: WON });
  db = addLeads(addLeads(db, 4, { ...lost, stage_id: NEW }), 1, { ...lost, stage_id: PROPOSITION });
  assert.equal(predictiveProbability(db, { stage_id: NEW }), 50);
  assert.equal(predictiveProbability(db, { stage_id: PROPOSITION }), 75); // 2 of 6 lost odds
});

test('an archived lead that still has a probability is not lost', () => {
  const db = addLeads(addLeads(noLeads(), 5, { stage_id: WON }), 5, { active: false, probability: 40, stage_id: NEW });
  assert.equal(predictiveProbability(db, { stage_id: NEW }), null);
});

test('a short history gives no certainty, unseen values are neutral and rare tags are ignored', () => {
  let db = addLeads(noLeads(), 4, { stage_id: WON, country: 'Egypt', medium: 'referral', source: 'fair', tag_ids: ['hot'] });
  db = addLeads(db, 1, { ...lost, stage_id: NEW, country: 'UAE', medium: 'website', source: 'ad', tag_ids: ['cold'] });
  const open = { stage_id: NEW, country: 'Egypt', medium: 'referral', source: 'fair' };
  const best = predictiveProbability(db, open);
  assert.ok(best > 80 && best <= 99.99, `best ${best}`);
  assert.equal(predictiveProbability(db, { ...open, tag_ids: ['hot'] }), best);
  assert.equal(predictiveProbability(db, { ...open, medium: 'phone' }), predictiveProbability(db, { ...open, medium: undefined }));

  db = addLeads(db, MIN_TAG_LEADS, { stage_id: WON, tag_ids: ['hot'] });
  db = addLeads(db, MIN_TAG_LEADS, { ...lost, stage_id: NEW, tag_ids: ['cold'] });
  assert.ok(predictiveProbability(db, { stage_id: NEW, tag_ids: ['hot'] }) > predictiveProbability(db, { stage_id: NEW, tag_ids: ['cold'] }));
});

test('lifecycle: open, lost, restored and won leads are rescored from the records', () => {
  let db = addLeads(addLeads(noLeads(), 3, { stage_id: WON, country: 'Egypt' }), 2, { ...lost, stage_id: NEW, country: 'UAE' });
  const made = create(db, 'crm.lead', { name: 'Deal', user: '', country: 'UAE', stage_id: NEW });
  db = refreshProbabilities(made.db);
  const open = read(db, 'crm.lead', made.id).automated_probability;
  assert.ok(open > 0 && open < 50, `open ${open}`);

  db = refreshProbabilities(write(db, 'crm.lead', made.id, lost));
  assert.equal(read(db, 'crm.lead', made.id).automated_probability, open, 'a lost lead is not rescored');

  db = refreshProbabilities(write(db, 'crm.lead', made.id, { active: true }));
  assert.equal(read(db, 'crm.lead', made.id).automated_probability, open, 'restored: learned history is the same again');

  db = write(db, 'crm.lead', made.id, { stage_id: WON });
  assert.equal(predictiveProbability(db, read(db, 'crm.lead', made.id)), 100);
  assert.equal(search(refreshProbabilities(db), 'crm.lead').find((l) => l.id === made.id).automated_probability, 100, 'a won stage wins the lead');
});

const addTeam = (db, vals) => create(db, 'crm.team', { name: 'T', ...vals });
const run = (db, id, at, opts) => assignLeads(db, read(db, 'crm.team', id), at, opts);
const given = (db, name) => db.records['crm.lead'].filter((l) => l.user === name).length;

test('capacity 0 is out of rotation, a member stored with none has no limit', () => {
  const team = addTeam(addLeads(noLeads(), 4, { type: 'lead' }), { member_ids: [{ name: 'Off', capacity: 0 }, { name: 'Free' }] });
  const db = run(team.db, team.id, '2026-06-01');
  assert.equal(given(db, 'Off'), 0);
  assert.equal(given(db, 'Free'), 4);
  const off = addTeam(addLeads(noLeads(), 2, { type: 'lead' }), { member_ids: [{ name: 'Off', capacity: 0 }] });
  assert.strictEqual(run(off.db, off.id, '2026-06-01'), off.db);
});

test('the monthly capacity is spread over days; the button hands out another day share', () => {
  const team = addTeam(addLeads(noLeads(), 20, { type: 'lead' }), { member_ids: [{ name: 'A', capacity: 90 }] });
  let db = run(team.db, team.id, '2026-06-01');
  assert.equal(given(db, 'A'), 3);
  assert.strictEqual(run(db, team.id, '2026-06-01'), db, 'the scheduler gives nothing more the same day');
  assert.equal(given(run(db, team.id, '2026-06-01', { force: true }), 'A'), 6);
  db = run(db, team.id, '2026-06-02');
  assert.equal(given(db, 'A'), 6);
});

test('lifecycle: a small capacity gives one a day, stops at the month and frees up 30 days later', () => {
  const team = addTeam(addLeads(noLeads(), 6, { type: 'lead' }), { member_ids: [{ name: 'A', capacity: 2 }] });
  let db = run(team.db, team.id, '2026-06-01');
  assert.equal(given(db, 'A'), 1);
  db = run(db, team.id, '2026-06-02');
  const first = db.records['crm.lead'].find((l) => l.user === 'A');
  db = write(db, 'crm.lead', first.id, lost); // a lost lead still counts against the month
  db = run(db, team.id, '2026-06-03', { force: true });
  assert.equal(given(db, 'A'), 2);
  assert.equal(given(run(db, team.id, '2026-07-01'), 'A'), 3, 'June 1 has left the window');
});

test('closed, archived and assigned leads are skipped and the most likely go first', () => {
  let db = addLeads(noLeads(), 1, { name: 'won', stage_id: WON });
  db = addLeads(db, 1, { name: 'archived', active: false });
  db = addLeads(db, 1, { name: 'owned', user: 'Someone' });
  db = addLeads(db, 1, { name: 'cold', probability: 5 });
  db = addLeads(db, 1, { name: 'hot', probability: 80 });
  const team = addTeam(db, { member_ids: [{ name: 'A', capacity: 30 }] });
  const done = run(team.db, team.id, '2026-06-01');
  assert.deepEqual(done.records['crm.lead'].filter((l) => l.user === 'A').map((l) => l.name), ['hot']);
});

const twoCompanies = () => {
  let db = noLeads();
  const second = create(db, 'res.company', { name: 'Second Co' });
  db = create(second.db, 'hr.employee', { name: 'Nadia Two', company_id: second.id }).db;
  return { db, second: second.id };
};

test('a team takes only leads of its company; a team without one takes every company', () => {
  let { db, second } = twoCompanies();
  db = addLeads(addLeads(db, 2, { type: 'lead', name: 'one', company_id: 1 }), 2, { type: 'lead', name: 'two', company_id: second });
  const team = addTeam(db, { company_id: second, leader: 'Nadia Two', member_ids: [{ name: 'Nadia Two' }] });
  const done = run(team.db, team.id, '2026-06-01');
  assert.deepEqual(done.records['crm.lead'].filter((l) => l.user).map((l) => l.name), ['two', 'two']);
  const shared = addTeam(db, { member_ids: [{ name: 'Anyone' }] });
  assert.equal(given(run(shared.db, shared.id, '2026-06-01'), 'Anyone'), 4);
});

test('leader and members must work for the team company', () => {
  const { db, second } = twoCompanies();
  const error = /does not belong to the company of this sales team/;
  assert.throws(() => addTeam(db, { company_id: second, leader: 'Mona Adel' }), error);
  assert.throws(() => addTeam(db, { company_id: second, member_ids: [{ name: 'Mona Adel' }] }), error);
  assert.throws(() => addTeam(db, { company_id: 1, member_ids: [{ name: 'Nadia Two' }] }), error);
  const team = addTeam(db, { company_id: second, member_ids: [{ name: 'Nadia Two' }, { name: 'Not an employee' }] });
  assert.throws(() => write(team.db, 'crm.team', team.id, { company_id: 1 }), error);
  assert.throws(() => write(team.db, 'crm.team', team.id, { leader: 'Mona Adel' }), error);
  assert.doesNotThrow(() => addTeam(db, { member_ids: [{ name: 'Mona Adel' }, { name: 'Nadia Two' }] }));
});

test('sync refuses a forged outsider and keeps the company; an old mismatch stays editable elsewhere', () => {
  const { db, second } = twoCompanies();
  const team = addTeam(db, { company_id: second, member_ids: [{ name: 'Nadia Two' }] });
  const forge = (from, vals) => ({ ...from, records: { ...from.records, 'crm.team': from.records['crm.team'].map((t) => (t.id === team.id ? { ...t, ...vals } : t)) } });
  const push = (from, vals) => applyDiff(from, diffDb(from, forge(from, vals)), { isAdmin: true });
  assert.throws(() => push(team.db, { member_ids: [{ name: 'Mona Adel' }] }), /does not belong to the company/);
  assert.equal(read(applyDiff(db, diffDb(db, team.db), { isAdmin: true }), 'crm.team', team.id).company_id, second);
  assert.equal(read(push(team.db, { company_id: null }), 'crm.team', team.id).company_id, null);
  const stale = forge(team.db, { leader: 'Mona Adel' });
  assert.equal(read(push(stale, { name: 'Renamed' }), 'crm.team', team.id).name, 'Renamed');
});

test('new leads rank by their score, not by the default probability', () => {
  let db = addLeads(addLeads(noLeads(), 5, { stage_id: WON, country: 'Egypt' }), 5, { ...lost, stage_id: NEW, country: 'France' });
  db = addLeads(addLeads(db, 1, { name: 'weak', country: 'France' }), 1, { name: 'strong', country: 'Egypt' });
  const team = addTeam(db, { member_ids: [{ name: 'A', capacity: 30 }] });
  assert.deepEqual(run(team.db, team.id, '2026-06-01').records['crm.lead'].filter((l) => l.user === 'A').map((l) => l.name), ['strong']);
});

test('a team of one company is hidden from the others, who cannot change it; a shared one is not', () => {
  const { db, second } = twoCompanies();
  const own = addTeam(db, { name: 'Second only', company_id: second });
  const shared = addTeam(own.db, { name: 'Everyone' });
  const first = new Set([1]);
  const seen = restrictRecords(shared.db, first).records['crm.team'].map((t) => t.name);
  assert.ok(seen.includes('Everyone') && !seen.includes('Second only'));
  const renamed = (id) => () => applyDiff(shared.db, diffDb(shared.db, write(shared.db, 'crm.team', id, { name: 'X' })), { companies: first });
  assert.throws(renamed(own.id));
  assert.doesNotThrow(renamed(shared.id));
});

test('a lead cannot take the team of another company, a forged change included; an old mismatch stays editable elsewhere', () => {
  const { db, second } = twoCompanies();
  const team = addTeam(db, { company_id: second });
  const error = /belongs to another company/;
  assert.throws(() => addLeads(team.db, 1, { company_id: 1, team_id: team.id }), error);
  const ours = addLeads(team.db, 1, { company_id: second, team_id: team.id });
  const { id } = ours.records['crm.lead'].at(-1);
  assert.throws(() => write(ours, 'crm.lead', id, { company_id: 1 }), error);
  const stale = { ...ours, records: { ...ours.records, 'crm.lead': ours.records['crm.lead'].map((l) => (l.id === id ? { ...l, company_id: 1 } : l)) } };
  assert.throws(() => applyDiff(ours, diffDb(ours, stale), { isAdmin: true }), error);
  assert.equal(read(write(stale, 'crm.lead', id, { name: 'Renamed' }), 'crm.lead', id).name, 'Renamed');
});

test('a shared team cannot become one company\'s while it holds leads of another', () => {
  const { db, second } = twoCompanies();
  const team = addTeam(db, {});
  const held = addLeads(team.db, 1, { company_id: 1, team_id: team.id });
  const error = /leads of another company/;
  assert.throws(() => write(held, 'crm.team', team.id, { company_id: second }), error);
  const forged = { ...held, records: { ...held.records, 'crm.team': held.records['crm.team'].map((t) => (t.id === team.id ? { ...t, company_id: second } : t)) } };
  assert.throws(() => applyDiff(held, diffDb(held, forged), { isAdmin: true }), error);
  assert.equal(read(write(held, 'crm.team', team.id, { company_id: 1 }), 'crm.team', team.id).company_id, 1);
});

test('migration 119 turns the old unlimited capacity of 0 into an empty one, once', () => {
  const up = MIGRATIONS.find((m) => m.version === 119).up;
  const old = { records: { 'crm.team': [{ id: 1, member_ids: [{ name: 'A', capacity: 0 }, { name: 'B', capacity: 20 }, { name: 'C', capacity: '0' }] }, { id: 2, company_id: 1 }] } };
  const done = up(old);
  assert.deepEqual(done.records['crm.team'][0].member_ids.map((m) => m.capacity), [null, 20, null]);
  assert.ok(!('company_id' in done.records['crm.team'][1])); // stamped before teams had a company
  assert.equal(up(done), done);
  assert.equal(up({ records: {} }).records['crm.team'], undefined);
});
