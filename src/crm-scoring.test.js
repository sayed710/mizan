import './models/index.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create, read, search, write } from './orm.js';
import { MIN_TAG_LEADS, predictiveProbability, refreshProbabilities } from './models/crmteams.js';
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
  assert.equal(search(refreshProbabilities(db), 'crm.lead').find((l) => l.id === made.id).automated_probability, open);
});
