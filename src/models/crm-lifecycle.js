// Opportunity lifecycle: won, lost or open, and the probability and dates that follow. Every write path (button, drag,
// form, import, REST) goes through the hooks here; the guard is what sync replays on the server.
import { currentAuthor, writeMany } from '../orm.js';
import { findCompanyCurrencyRecord, roundCurrency } from '../money.js';
import { today } from './common.js';
import { defaultStage } from './crm.js';
import { predictiveProbability } from './crmteams.js';

/** Probability of a new lead, and of one leaving won or lost when there is no history to score it. */
export const DEFAULT_PROBABILITY = 10;

/** Whether the lead sits in a won stage, by the stage's flag (legacy rows may still hold the stage name). */
export function inWonStage(db, lead) {
  const stages = db.records['crm.stage'] ?? [];
  if (typeof lead.stage_id === 'number') return Boolean(stages.find((s) => s.id === lead.stage_id)?.is_won);
  if (!lead.stage_id) return false;
  const name = String(lead.stage_id).toLowerCase();
  return name === 'won' || Boolean(stages.find((s) => s.name?.toLowerCase() === name)?.is_won);
}

const closedAs = (db, lead) => {
  if (inWonStage(db, lead) || Number(lead.probability) >= 100) return 'won';
  return lead.active === false ? 'lost' : null;
};

/** Score of an open lead against the history, counting the lead itself as it is now. */
function openProbability(db, lead) {
  const leads = (db.records['crm.lead'] ?? []).map((l) => (l.id === lead.id ? lead : l));
  return predictiveProbability({ ...db, records: { ...db.records, 'crm.lead': leads } }, lead) ?? DEFAULT_PROBABILITY;
}

const both = (p) => ({ probability: p, automated_probability: p });

/** A stage change only touches the probability when it enters or leaves a won stage; a manual one is kept otherwise. */
export function stageOnchange(db, lead, previous) {
  if (inWonStage(db, lead)) return both(100);
  if (previous && inWonStage(db, previous) && Number(previous.probability) === 100) return both(openProbability(db, lead));
  return {};
}

/** The values one write really stores. Sync replays this on the server too, with no `before` for a new record. */
export function finalizeLead(db, clean, before) {
  if (!before) return clean;
  const next = { ...clean };
  const lead = () => ({ ...before, ...next });
  const moved = lead().stage_id !== before.stage_id;
  const won = inWonStage(db, lead());
  if (moved && lead().date_last_stage_update === before.date_last_stage_update) next.date_last_stage_update = today();

  if (moved && won) {
    // Entering a won stage wins the opportunity, whatever else the same write says.
    if (before.active === false || lead().active === false) Object.assign(next, { active: true, lost_reason_id: null, lost_feedback: '' });
    Object.assign(next, both(100));
  } else {
    const active = lead().active !== false;
    const restored = before.active === false && active && (Number(before.probability) === 0 || Boolean(before.lost_reason_id));
    const leftWon = moved && !won && inWonStage(db, before) && Number(before.probability) === 100;
    const losing = !active && !won && Boolean(lead().lost_reason_id) && (before.active !== false || leftWon);
    if (restored) Object.assign(next, { lost_reason_id: null, lost_feedback: '' });
    if (losing) Object.assign(next, both(0));
    else if (lead().probability === before.probability) {
      if (restored) Object.assign(next, both(won ? 100 : openProbability(db, lead())));
      else if (leftWon) Object.assign(next, both(openProbability(db, lead())));
    }
  }

  const result = lead();
  if (result.date_closed === before.date_closed) {
    const closed = closedAs(db, result);
    if (closed && closed !== closedAs(db, before)) next.date_closed = today();
    else if (!closed && result.date_closed) next.date_closed = null;
  }
  if ((result.user || '') !== (before.user || '') && result.assign_date === before.assign_date) {
    if (result.user) next.assign_date = today();
    else if (result.assign_date) next.assign_date = null;
  }
  if (before.type === 'lead' && result.type === 'opportunity' && !result.date_conversion) next.date_conversion = today();
  return next;
}

/** The same rules for a new record. */
export function prepareLead(db, vals) {
  const lead = { ...vals, stage_id: vals.stage_id ?? defaultStage(db, 'crm.stage', 'team_ids', vals.team_id) };
  const extra = {};
  if (inWonStage(db, lead)) Object.assign(extra, both(100));
  else if (lead.active === false && lead.lost_reason_id) Object.assign(extra, both(0));
  const closed = closedAs(db, { ...lead, ...extra });
  if (closed && !vals.date_closed) extra.date_closed = today();
  if ((vals.user ?? currentAuthor()) && !vals.assign_date) extra.assign_date = today();
  return { db, vals: { ...vals, ...extra } };
}

/** Records already broken before this change stay editable, so they can be repaired. */
export function guardLead(db, before, lead) {
  for (const key of ['probability', 'automated_probability']) {
    const value = lead[key];
    if (value != null && value !== '' && !(value >= 0 && value <= 100) && value !== before?.[key]) return 'Probability must be between 0 and 100';
  }
  const broken = (r) => inWonStage(db, r) && (Number(r.probability) !== 100 || (r.active === false && Boolean(r.lost_reason_id)));
  if (broken(lead) && !(before && broken(before))) return 'A lead in a Won stage keeps a 100% probability and cannot be lost. Move it to another stage first.';
  return null;
}

/** What turning "Is Won" on or off on a stage changes on the leads standing in it, by lead id. */
export function stageWonChanges(db, stage, before) {
  const updates = new Map();
  if (!before || Boolean(before.is_won) === Boolean(stage.is_won)) return updates;
  // ponytail: the history is rescanned per lead leaving won; batch the scorer if a stage ever holds thousands.
  for (const lead of db.records['crm.lead'] ?? []) {
    if (lead.stage_id !== stage.id || lead.active === false) continue;
    const isFull = Number(lead.probability) === 100;
    if (stage.is_won && !(isFull && lead.date_closed)) updates.set(lead.id, { ...both(100), date_closed: lead.date_closed || today() });
    else if (!stage.is_won && isFull) updates.set(lead.id, { ...both(openProbability(db, lead)), date_closed: null });
  }
  return updates;
}

export const applyStageWon = (db, stage, before) => writeMany(db, 'crm.lead', stageWonChanges(db, stage, before));

export const proratedRevenue = (db, lead) => roundCurrency(
  (Number(lead.expected_revenue) || 0) * (Number(lead.probability) || 0) / 100,
  findCompanyCurrencyRecord(db, lead.company_id ?? 1),
);

/** Whole days between two dates, or null while either is unknown. */
export const daysBetween = (from, to) => (from && to ? Math.abs(Math.round((Date.parse(to) - Date.parse(from)) / 86400000)) : null);
